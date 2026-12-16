#!/usr/bin/env python3
"""Blossom isolated Ansible worker.

Consumes `automation.run` jobs from PostgreSQL `pgboss.job`, fetches short-lived
(15-minute) ephemeral SSH CA credentials from Blossom's internal control-plane
API, executes `ansible-runner` inside an ephemeral 0700 tmpfs workspace, streams
events back to PostgreSQL (`automation_job_event` + `NOTIFY automation_job_events`),
and wipes all workspace credentials in `finally`.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import ansible_runner
import httpx
import psycopg
from psycopg.rows import dict_row

QUEUE_NAME = "automation.run"
EVENTS_CHANNEL = "automation_job_events"
PLAYBOOKS_DIR = Path(__file__).resolve().parent / "playbooks"
TMP_ROOT = Path(os.environ.get("RUNNER_TMP_ROOT", "/tmp/blossom-runner"))
POLL_INTERVAL_SECONDS = float(os.environ.get("WORKER_POLL_INTERVAL", "2.0"))
JOB_TIMEOUT_SECONDS = int(os.environ.get("WORKER_JOB_TIMEOUT", "1800"))

_PEM_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/-]+=*", re.IGNORECASE)

_shutdown_requested = False


def _handle_signal(signum: int, _frame: Any) -> None:
    global _shutdown_requested
    print(f"[ansible-worker] received signal {signum}, shutting down gracefully", flush=True)
    _shutdown_requested = True


def scrub_output(text: str) -> str:
    text = _PEM_RE.sub("[REDACTED PRIVATE KEY]", text)
    text = _BEARER_RE.sub(r"\1[REDACTED]", text)
    return text


def resolve_builtin_playbook(playbook_file: str) -> Path:
    if not playbook_file or "/" in playbook_file or "\\" in playbook_file or ".." in playbook_file:
        raise ValueError(f"Invalid built-in playbook filename: {playbook_file!r}")
    candidate = (PLAYBOOKS_DIR / playbook_file).resolve()
    if candidate.parent != PLAYBOOKS_DIR.resolve() or not candidate.is_file():
        raise FileNotFoundError(f"Built-in playbook not found: {playbook_file}")
    return candidate


def fetch_job_credentials(
    base_url: str, worker_token: str, job_id: str
) -> dict[str, Any]:
    url = f"{base_url.rstrip('/')}/api/internal/automation/jobs/{job_id}/credentials"
    with httpx.Client(timeout=30.0) as client:
        resp = client.post(
            url,
            headers={
                "Authorization": f"Bearer {worker_token}",
                "Accept": "application/json",
            },
        )
        resp.raise_for_status()
        return resp.json()


def build_inventory(
    creds: dict[str, Any],
    key_path: Path,
    cert_path: Path,
    known_hosts_path: Path,
) -> dict[str, Any]:
    ssh_common_args = (
        f"-o IdentitiesOnly=yes "
        f"-o StrictHostKeyChecking=yes "
        f"-o UserKnownHostsFile={known_hosts_path} "
        f"-o CertificateFile={cert_path} "
        f"-o ConnectTimeout=15 "
        f"-o BatchMode=yes"
    )

    hostvars: dict[str, Any] = {}
    groups: dict[str, dict[str, Any]] = {"all": {"hosts": [], "children": []}}

    for host in creds.get("hosts", []):
        server_id = host["serverId"]
        groups["all"]["hosts"].append(server_id)
        hostvars[server_id] = {
            "ansible_host": host["sshHost"],
            "ansible_port": int(host["sshPort"]),
            "ansible_user": host["sshUsername"],
            "ansible_ssh_private_key_file": str(key_path),
            "ansible_ssh_common_args": ssh_common_args,
            "blossom_server_id": server_id,
            "blossom_server_name": host["name"],
            "blossom_proxy_enabled": bool(host.get("proxyEnabled", False)),
            "blossom_ca_public_key": creds["ssh"].get("caPublicKey", ""),
        }
        if host.get("enrollmentGrant"):
            hostvars[server_id]["blossom_enrollment_grant"] = host["enrollmentGrant"]
        if host.get("enrollmentOrigin"):
            hostvars[server_id]["blossom_control_plane_url"] = host["enrollmentOrigin"]

        for slug in host.get("groupSlugs", []):
            if slug in ("all", "ungrouped", "localhost"):
                continue
            grp = groups.setdefault(slug, {"hosts": []})
            if server_id not in grp["hosts"]:
                grp["hosts"].append(server_id)
            if slug not in groups["all"]["children"]:
                groups["all"]["children"].append(slug)

    return {
        "_meta": {"hostvars": hostvars},
        **groups,
    }


def claim_next_job(conn: psycopg.Connection[Any]) -> dict[str, Any] | None:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            WITH next_job AS (
                SELECT id
                FROM pgboss.job
                WHERE name = %s
                  AND state = 'created'
                  AND start_after <= now()
                ORDER BY priority DESC, created_on ASC
                FOR UPDATE SKIP LOCKED
                LIMIT 1
            )
            UPDATE pgboss.job j
            SET state = 'active',
                started_on = now()
            FROM next_job
            WHERE j.id = next_job.id
            RETURNING j.id, j.data
            """,
            (QUEUE_NAME,),
        )
        row = cur.fetchone()
    conn.commit()
    return row


def complete_pgboss_job(
    conn: psycopg.Connection[Any],
    boss_job_id: str,
    succeeded: bool,
    output: dict[str, Any],
) -> None:
    state = "completed" if succeeded else "failed"
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE pgboss.job
            SET state = %s,
                completed_on = now(),
                output = %s::jsonb
            WHERE id = %s
            """,
            (state, json.dumps(output), boss_job_id),
        )
    conn.commit()


def execute_automation_job(
    conn: psycopg.Connection[Any],
    base_url: str,
    worker_token: str,
    payload: dict[str, Any],
) -> bool:
    job_id = str(payload["jobId"])
    playbook_file = payload.get("playbookFile")
    check_mode = bool(payload.get("checkMode", False))

    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE automation_job
            SET status = 'running', started_at = now()
            WHERE id = %s AND status = 'queued'
            RETURNING id
            """,
            (job_id,),
        )
        if cur.fetchone() is None:
            conn.commit()
            print(f"[ansible-worker] job {job_id} is no longer queued, skipping", flush=True)
            return True
    conn.commit()

    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    os.chmod(TMP_ROOT, 0o700)
    work_dir = Path(tempfile.mkdtemp(prefix=f"job-{job_id[:8]}-", dir=str(TMP_ROOT)))
    os.chmod(work_dir, 0o700)

    seq_counter = 0

    def emit_event(
        event_type: str,
        stdout: str,
        server_id: str | None = None,
        task_name: str | None = None,
        event_payload: dict[str, Any] | None = None,
    ) -> None:
        nonlocal seq_counter
        seq_counter += 1
        clean_stdout = scrub_output(stdout)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO automation_job_event (job_id, server_id, seq, event_type, task_name, stdout, payload_json)
                VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb)
                """,
                (
                    job_id,
                    server_id,
                    seq_counter,
                    event_type,
                    task_name,
                    clean_stdout,
                    json.dumps(event_payload) if event_payload else None,
                ),
            )
            notify_msg = json.dumps(
                {
                    "jobId": job_id,
                    "kind": "event",
                    "seq": seq_counter,
                    "serverId": server_id,
                    "eventType": event_type,
                    "taskName": task_name,
                    "stdout": clean_stdout[:2048],
                }
            )
            cur.execute("SELECT pg_notify(%s, %s)", (EVENTS_CHANNEL, notify_msg))
        conn.commit()

    def update_host_status(
        server_id: str,
        status: str,
        task_name: str | None = None,
        error_msg: str | None = None,
        inc_ok: int = 0,
        inc_changed: int = 0,
        inc_failed: int = 0,
        inc_unreachable: int = 0,
    ) -> None:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE automation_job_host
                SET status = %s,
                    ok_count = ok_count + %s,
                    changed_count = changed_count + %s,
                    failed_count = failed_count + %s,
                    unreachable_count = unreachable_count + %s,
                    last_task_name = COALESCE(%s, last_task_name),
                    last_error = COALESCE(%s, last_error),
                    updated_at = now()
                WHERE job_id = %s AND server_id = %s
                """,
                (
                    status,
                    inc_ok,
                    inc_changed,
                    inc_failed,
                    inc_unreachable,
                    task_name,
                    scrub_output(error_msg)[:1000] if error_msg else None,
                    job_id,
                    server_id,
                ),
            )
        conn.commit()

    succeeded = False
    summary = "Completed"
    try:
        creds = fetch_job_credentials(base_url, worker_token, job_id)

        ssh_dir = work_dir / "ssh"
        ssh_dir.mkdir(mode=0o700)
        key_path = ssh_dir / "id_ed25519"
        cert_path = ssh_dir / "id_ed25519-cert.pub"
        known_hosts_path = ssh_dir / "known_hosts"

        key_path.write_text(creds["ssh"]["privateKeyPem"], encoding="utf-8")
        os.chmod(key_path, 0o600)
        cert_path.write_text(creds["ssh"]["certificate"] + "\n", encoding="utf-8")
        os.chmod(cert_path, 0o644)
        known_hosts_path.write_text(
            (creds["ssh"].get("knownHosts") or "") + "\n", encoding="utf-8"
        )
        os.chmod(known_hosts_path, 0o600)

        project_dir = work_dir / "project"
        project_dir.mkdir(mode=0o700)
        if creds.get("customYaml"):
            playbook_path = project_dir / "playbook.yml"
            playbook_path.write_text(creds["customYaml"], encoding="utf-8")
        elif playbook_file:
            src_playbook = resolve_builtin_playbook(str(playbook_file))
            playbook_path = project_dir / src_playbook.name
            shutil.copy2(src_playbook, playbook_path)
        else:
            raise ValueError("Job has neither builtin playbookFile nor customYaml")

        inventory_dir = work_dir / "inventory"
        inventory_dir.mkdir(mode=0o700)
        inventory_path = inventory_dir / "hosts.json"
        inventory = build_inventory(creds, key_path, cert_path, known_hosts_path)
        inventory_path.write_text(json.dumps(inventory, indent=2), encoding="utf-8")

        def event_handler(event: dict[str, Any]) -> bool:
            ev_type = str(event.get("event") or "unknown")
            ev_data = event.get("event_data") or {}
            host_id = ev_data.get("host")
            task_name = ev_data.get("task")
            stdout = str(event.get("stdout") or "")

            if stdout.strip() or ev_type.startswith("runner_on_"):
                emit_event(
                    event_type=ev_type,
                    stdout=stdout,
                    server_id=host_id,
                    task_name=task_name,
                )

            if host_id:
                res = ev_data.get("res") or {}
                if ev_type == "runner_on_start":
                    update_host_status(host_id, "running", task_name=task_name)
                elif ev_type == "runner_on_ok":
                    changed = bool(res.get("changed"))
                    update_host_status(
                        host_id,
                        "changed" if changed else "ok",
                        task_name=task_name,
                        inc_ok=1,
                        inc_changed=1 if changed else 0,
                    )
                elif ev_type == "runner_on_failed":
                    err_msg = str(res.get("msg") or res.get("stderr") or "Task failed")
                    update_host_status(
                        host_id,
                        "failed",
                        task_name=task_name,
                        error_msg=err_msg,
                        inc_failed=1,
                    )
                elif ev_type == "runner_on_unreachable":
                    err_msg = str(res.get("msg") or "Host unreachable")
                    update_host_status(
                        host_id,
                        "unreachable",
                        task_name=task_name,
                        error_msg=err_msg,
                        inc_unreachable=1,
                    )
            return True

        cmdline = "--check" if check_mode else None
        result = ansible_runner.run(
            private_data_dir=str(work_dir),
            playbook=playbook_path.name,
            inventory=str(inventory_path),
            extravars=creds.get("extraVars") or {},
            cmdline=cmdline,
            quiet=True,
            timeout=JOB_TIMEOUT_SECONDS,
            event_handler=event_handler,
        )

        succeeded = result.status == "successful" and result.rc == 0
        summary = f"ansible-runner exited with status={result.status}, rc={result.rc}"
    except Exception as exc:
        succeeded = False
        summary = f"Worker error: {scrub_output(str(exc))}"
        emit_event("worker_error", summary)
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        final_status = "succeeded" if succeeded else "failed"
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE automation_job
                SET status = CASE WHEN status = 'cancelled' THEN 'cancelled' ELSE %s END,
                    summary_message = %s,
                    finished_at = now()
                WHERE id = %s
                """,
                (final_status, summary[:1000], job_id),
            )
            cur.execute(
                "SELECT pg_notify(%s, %s)",
                (
                    EVENTS_CHANNEL,
                    json.dumps({"jobId": job_id, "kind": "done", "status": final_status}),
                ),
            )
        conn.commit()

    return succeeded


def main() -> int:
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    db_url = os.environ.get("DATABASE_URL")
    base_url = os.environ.get("BLOSSOM_INTERNAL_URL", "http://app:3000")
    worker_token = os.environ.get("AUTOMATION_WORKER_TOKEN")

    if not db_url:
        print("[ansible-worker] DATABASE_URL is required", file=sys.stderr)
        return 1
    if not worker_token:
        print("[ansible-worker] AUTOMATION_WORKER_TOKEN is required", file=sys.stderr)
        return 1

    print(
        f"[ansible-worker] started; polling queue '{QUEUE_NAME}' against {base_url}",
        flush=True,
    )

    while not _shutdown_requested:
        try:
            with psycopg.connect(db_url) as conn:
                while not _shutdown_requested:
                    job = claim_next_job(conn)
                    if not job:
                        time.sleep(POLL_INTERVAL_SECONDS)
                        continue
                    boss_job_id = str(job["id"])
                    payload = job["data"] or {}
                    print(
                        f"[ansible-worker] claimed boss job {boss_job_id} (automation_job={payload.get('jobId')})",
                        flush=True,
                    )
                    ok = execute_automation_job(conn, base_url, worker_token, payload)
                    complete_pgboss_job(
                        conn,
                        boss_job_id,
                        ok,
                        {"jobId": payload.get("jobId"), "succeeded": ok},
                    )
        except Exception as exc:
            print(f"[ansible-worker] loop error: {exc}", file=sys.stderr, flush=True)
            time.sleep(5.0)

    print("[ansible-worker] exited cleanly", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
