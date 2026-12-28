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
    case "deploy-gost-tunnel":
      return {
        name: m.admin_automation_playbook_deploy_gost_tunnel_name(),
        description:
          m.admin_automation_playbook_deploy_gost_tunnel_description(),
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

export function automationPlaybookVarDisplay(spec: {
  name: string;
  label: string;
  description: string;
}): { label: string; description: string } {
  switch (spec.name) {
    case "blossom_ssh_user":
      return {
        label: m.admin_automation_var_blossom_ssh_user_label(),
        description: m.admin_automation_var_blossom_ssh_user_desc(),
      };
    case "disable_password_auth":
      return {
        label: m.admin_automation_var_disable_password_auth_label(),
        description: m.admin_automation_var_disable_password_auth_desc(),
      };
    case "enable_bbr":
      return {
        label: m.admin_automation_var_enable_bbr_label(),
        description: m.admin_automation_var_enable_bbr_desc(),
      };
    case "ssh_port":
      return {
        label: m.admin_automation_var_ssh_port_label(),
        description: m.admin_automation_var_ssh_port_desc(),
      };
    case "allow_reboot":
      return {
        label: m.admin_automation_var_allow_reboot_label(),
        description: m.admin_automation_var_allow_reboot_desc(),
      };
    case "reboot_timeout":
      return {
        label: m.admin_automation_var_reboot_timeout_label(),
        description: m.admin_automation_var_reboot_timeout_desc(),
      };
    case "agent_image_tag":
      return {
        label: m.admin_automation_var_agent_image_tag_label(),
        description: m.admin_automation_var_agent_image_tag_desc(),
      };
    case "gost_version":
      return {
        label: m.admin_automation_var_gost_version_label(),
        description: m.admin_automation_var_gost_version_desc(),
      };
    case "target_distro":
      return {
        label: m.admin_automation_var_target_distro_label(),
        description: m.admin_automation_var_target_distro_desc(),
      };
    case "confirm_destructive_reinstall":
      return {
        label: m.admin_automation_var_confirm_destructive_reinstall_label(),
        description:
          m.admin_automation_var_confirm_destructive_reinstall_desc(),
      };
    default:
      return {
        label: spec.label,
        description: spec.description,
      };
  }
}
