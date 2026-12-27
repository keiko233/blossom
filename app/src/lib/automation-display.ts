import { m } from "@/paraglide/messages";

export function automationPlaybookDisplay(playbook: {
  slug: string;
  name: string;
  description: string;
}): { name: string; description: string } {
  switch (playbook.slug) {
    case "onboard-ssh":
      return {
        name: m.admin_automation_playbook_onboard_ssh_name(),
        description: m.admin_automation_playbook_onboard_ssh_description(),
      };
    case "baseline-hardening":
      return {
        name: m.admin_automation_playbook_baseline_hardening_name(),
        description:
          m.admin_automation_playbook_baseline_hardening_description(),
      };
    case "os-upgrade-reboot":
      return {
        name: m.admin_automation_playbook_os_upgrade_reboot_name(),
        description:
          m.admin_automation_playbook_os_upgrade_reboot_description(),
      };
    case "deploy-blossom-agent":
      return {
        name: m.admin_automation_playbook_deploy_blossom_agent_name(),
        description:
          m.admin_automation_playbook_deploy_blossom_agent_description(),
      };
    case "rebuild-proxy-host":
      return {
        name: m.admin_automation_playbook_rebuild_proxy_host_name(),
        description:
          m.admin_automation_playbook_rebuild_proxy_host_description(),
      };
    case "reinstall-os":
      return {
        name: m.admin_automation_playbook_reinstall_os_name(),
        description: m.admin_automation_playbook_reinstall_os_description(),
      };
    default:
      return {
        name: playbook.name,
        description: playbook.description,
      };
  }
}

export function automationSourceLabel(source: "builtin" | "custom"): string {
  return source === "builtin"
    ? m.admin_automation_source_builtin()
    : m.admin_automation_source_custom();
}

export function automationStatusLabel(status: string): string {
  switch (status) {
    case "queued":
      return m.admin_automation_status_queued();
    case "running":
      return m.admin_automation_status_running();
    case "succeeded":
      return m.admin_automation_status_succeeded();
    case "failed":
      return m.admin_automation_status_failed();
    case "cancelled":
      return m.admin_automation_status_cancelled();
    case "pending":
      return m.admin_automation_status_pending();
    case "ok":
      return m.admin_automation_status_ok();
    case "changed":
      return m.admin_automation_status_changed();
    case "unreachable":
      return m.admin_automation_status_unreachable();
    case "skipped":
      return m.admin_automation_status_skipped();
    default:
      return status;
  }
}
