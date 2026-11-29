import {
  execText,
  rollbackUnitName,
  shellQuote,
  type SshExecutor,
} from "@/lib/ssh-exec";
import { SshJobError } from "@/lib/ssh-job-runner";

/**
 * Remote, self-contained dead-man's switch (spec §5.1):
 *
 *   arm -> apply runtime -> verify on a fresh connection -> disarm
 *
 * `arm` schedules `restoreScript` on the host with
 * `systemd-run --on-active=90s --unit=blossom-rollback-<opId>` and confirms
 * the timer is active BEFORE anything changes. If the control plane crashes,
 * loses the connection, or never verifies, the host restores itself after 90
 * seconds without any further input. Only a verified success disarms it.
 */

export const SSH_ROLLBACK_DELAY_SECONDS = 90;

export interface ArmedRollback {
  unit: string;
}

/** `sudo -n` prefix, or nothing when already root. */
export type PrivilegePrefix = "" | "sudo -n ";

export async function armRollback(
  session: SshExecutor,
  operationId: string,
  restoreScript: string,
  sudo: PrivilegePrefix,
): Promise<ArmedRollback> {
  const unit = rollbackUnitName(operationId);
  const arm = await execText(
    session,
    `${sudo}systemd-run --quiet --on-active=${SSH_ROLLBACK_DELAY_SECONDS}s --timer-property=AccuracySec=1s --unit=${unit} --description=${shellQuote("Blossom dead-man rollback")} /bin/sh -c ${shellQuote(restoreScript)}`,
  );
  if (arm.exitCode !== 0) {
    throw new SshJobError(
      "rollback_arm_failed",
      "Could not arm the remote rollback timer",
    );
  }
  const state = await execText(
    session,
    `${sudo}systemctl is-active ${unit}.timer`,
  );
  if (state.stdout.trim() !== "active") {
    throw new SshJobError(
      "rollback_arm_failed",
      "The remote rollback timer is not active",
    );
  }
  return { unit };
}

/** Stops the timer only after verified success. */
export async function disarmRollback(
  session: SshExecutor,
  armed: ArmedRollback,
  sudo: PrivilegePrefix,
): Promise<void> {
  const result = await execText(
    session,
    `${sudo}systemctl stop ${armed.unit}.timer && ! ${sudo}systemctl is-active --quiet ${armed.unit}.timer`,
  );
  if (result.exitCode !== 0) {
    throw new SshJobError(
      "rollback_disarm_failed",
      "The change verified but the rollback timer could not be stopped; it will restore the previous state",
      "rolled_back",
    );
  }
}

/**
 * Runs the restore now (instead of waiting for the timer) and stops the timer.
 * Best effort: if this connection is already gone, the timer still fires.
 */
export async function triggerRollback(
  session: SshExecutor,
  armed: ArmedRollback,
  sudo: PrivilegePrefix,
): Promise<void> {
  await execText(
    session,
    `${sudo}systemctl start ${armed.unit}.service; ${sudo}systemctl stop ${armed.unit}.timer`,
  ).catch(() => undefined);
}
