"use client";

import type { SshSftpEntry } from "@blossom/contracts/ssh-host-ops";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpIcon,
  FileIcon,
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  UploadIcon,
} from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";

import { PageContent, PageToolbar } from "@/components/app-shell/page-header";
import { TableSkeleton } from "@/components/app-shell/skeletons";
import { WorkspaceViewport } from "@/components/app-shell/workspace";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Confirm } from "@/components/ui/confirm";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatBytes, formatDateTime } from "@/lib/format";
import {
  formatSftpMode,
  isAuthorizedKeysSftpPath,
  isEditableSftpFile,
  isSensitiveSftpUploadPath,
  joinSftpPath,
  sftpBreadcrumbs,
  sftpEntryKey,
  sftpParentPath,
} from "@/lib/ssh-sftp-view";
import { m } from "@/paraglide/messages";
import type { ServerDTO } from "@/query/servers";
import { mutateSshSftpEntryFn } from "@/query/ssh-ops";
import { getSshProfile } from "@/query/ssh-profiles";

type SftpList = {
  path: string;
  home: string;
  entries: SshSftpEntry[];
};

class SftpRequestError extends Error {
  constructor(readonly code: string) {
    super(`SFTP request failed: ${code}`);
    this.name = "SftpRequestError";
  }
}

function errorCodeOf(error: unknown): string {
  if (error instanceof SftpRequestError) return error.code;
  return "failure";
}

function normalizeErrorCode(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value)
    ? value
    : "failure";
}

async function responseError(response: Response): Promise<SftpRequestError> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return new SftpRequestError(normalizeErrorCode(body?.error));
}

function sftpUrl(serverId: string, op: string, path?: string): string {
  const base = `/api/admin/servers/${encodeURIComponent(serverId)}/ssh/sftp/${op}`;
  return path === undefined ? base : `${base}?path=${encodeURIComponent(path)}`;
}

async function listSftpDirectory(
  serverId: string,
  path: string,
): Promise<SftpList> {
  const response = await fetch(sftpUrl(serverId, "list", path), {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!response.ok) throw await responseError(response);
  return (await response.json()) as SftpList;
}

async function readSftpText(
  serverId: string,
  path: string,
): Promise<{ text: string; sensitive: boolean }> {
  const response = await fetch(sftpUrl(serverId, "read", path), {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!response.ok) throw await responseError(response);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.startsWith("text/plain")) {
    throw new SftpRequestError("text_plain_required");
  }
  return {
    text: await response.text(),
    sensitive: response.headers.get("x-blossom-sensitive") === "1",
  };
}

async function uploadSftpFile(
  serverId: string,
  path: string,
  file: File,
  confirmSensitive: boolean,
): Promise<void> {
  const headers: Record<string, string> = {};
  if (confirmSensitive) headers["x-blossom-confirm-sensitive"] = "1";
  const response = await fetch(sftpUrl(serverId, "upload", path), {
    method: "POST",
    headers,
    body: file,
    credentials: "same-origin",
  });
  if (!response.ok) throw await responseError(response);
}

async function writeSftpText(
  serverId: string,
  path: string,
  text: string,
  sensitive: boolean,
): Promise<void> {
  const headers: Record<string, string> = {
    "content-type": "text/plain; charset=utf-8",
  };
  if (sensitive) headers["x-blossom-confirm-sensitive"] = "1";
  const response = await fetch(sftpUrl(serverId, "write", path), {
    method: "POST",
    headers,
    body: text,
    credentials: "same-origin",
  });
  if (!response.ok) throw await responseError(response);
}

function SftpUnavailable({
  title,
  description,
  serverId,
}: {
  title: string;
  description: string;
  serverId: string;
}): React.ReactElement {
  return (
    <Empty className="p-6">
      <EmptyHeader>
        <EmptyTitle className="text-base">{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          variant="outline"
          render={
            <Link
              to="/admin/servers/$serverId/connection"
              params={{ serverId }}
            />
          }
        >
          {m.admin_proxies_servers_sftp_go_to_connection()}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function SftpBreadcrumbs({
  crumbs,
  onNavigate,
}: {
  crumbs: ReturnType<typeof sftpBreadcrumbs>;
  onNavigate(path: string): void;
}): React.ReactElement {
  return (
    <Breadcrumb
      aria-label={m.admin_proxies_servers_sftp_breadcrumb_label()}
      className="min-w-0"
    >
      <BreadcrumbList className="flex-nowrap">
        {crumbs.map((crumb, index) => {
          const current = index === crumbs.length - 1;
          return (
            <BreadcrumbItem key={crumb.path} className="min-w-0">
              {index > 0 ? <BreadcrumbSeparator /> : null}
              {current ? (
                <BreadcrumbPage className="truncate font-mono text-xs">
                  {crumb.label}
                </BreadcrumbPage>
              ) : (
                <button
                  type="button"
                  className="max-w-48 truncate rounded-sm font-mono text-xs transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/24"
                  onClick={() => onNavigate(crumb.path)}
                >
                  {crumb.label}
                </button>
              )}
            </BreadcrumbItem>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

function validEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\0")
  );
}

function SftpNameDialog({
  kind,
  entry,
  currentPath,
  serverId,
  onClose,
}: {
  kind: "mkdir" | "rename";
  entry?: SshSftpEntry;
  currentPath: string;
  serverId: string;
  onClose(): void;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const [name, setName] = useState(entry?.name ?? "");
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: async () => {
      if (!validEntryName(name.trim())) {
        throw new Error("invalid_name");
      }
      if (kind === "mkdir") {
        return mutateSshSftpEntryFn({
          data: {
            serverId,
            op: "mkdir",
            path: joinSftpPath(currentPath, name.trim()),
          },
        });
      }
      if (!entry) throw new Error("missing_entry");
      return mutateSshSftpEntryFn({
        data: {
          serverId,
          op: "rename",
          from: entry.path,
          to: joinSftpPath(currentPath, name.trim()),
          confirmSensitive: entry.sensitive,
        },
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-sftp", serverId],
      });
      toastManager.add({
        type: "success",
        title:
          kind === "mkdir"
            ? m.admin_proxies_servers_sftp_folder_created()
            : m.admin_proxies_servers_sftp_rename_success(),
      });
      onClose();
    },
    onError: (cause) => {
      setError(
        cause instanceof Error && cause.message === "invalid_name"
          ? "__invalid_name"
          : errorCodeOf(cause),
      );
    },
  });

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (!validEntryName(name.trim())) {
      setError("__invalid_name");
      return;
    }
    if (kind === "rename" && entry?.sensitive) {
      void Confirm.call({
        title: m.admin_proxies_servers_sftp_sensitive_title(),
        description: m.admin_proxies_servers_sftp_sensitive_description(),
        confirmLabel: m.admin_proxies_servers_sftp_action_rename(),
        cancelLabel: m.admin_proxies_servers_form_cancel(),
        destructive: true,
        onConfirm: () => mutation.mutateAsync(),
      });
      return;
    }
    mutation.mutate();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) onClose();
      }}
    >
      <DialogPopup>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>
              {kind === "mkdir"
                ? m.admin_proxies_servers_sftp_new_folder_title()
                : m.admin_proxies_servers_sftp_rename_title({
                    name: entry?.name ?? "",
                  })}
            </DialogTitle>
            <DialogDescription>
              {kind === "mkdir"
                ? m.admin_proxies_servers_sftp_new_folder_description({
                    path: currentPath,
                  })
                : m.admin_proxies_servers_sftp_rename_description()}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-2">
            <Label htmlFor="sftp-entry-name">
              {kind === "mkdir"
                ? m.admin_proxies_servers_sftp_folder_name()
                : m.admin_proxies_servers_sftp_new_name()}
            </Label>
            <Input
              id="sftp-entry-name"
              name="name"
              value={name}
              autoFocus
              required
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
            />
            {error ? (
              <p className="text-xs text-destructive-foreground" role="alert">
                {error === "__invalid_name"
                  ? m.admin_proxies_servers_sftp_invalid_name()
                  : m.admin_proxies_servers_sftp_mutation_error({
                      code: error,
                    })}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              disabled={mutation.isPending}
              render={<Button variant="ghost" />}
            >
              {m.admin_proxies_servers_form_cancel()}
            </DialogClose>
            <Button type="submit" loading={mutation.isPending}>
              {kind === "mkdir"
                ? m.admin_proxies_servers_sftp_create()
                : m.admin_proxies_servers_sftp_save()}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function SftpUploadDialog({
  serverId,
  currentPath,
  onClose,
}: {
  serverId: string;
  currentPath: string;
  onClose(): void;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [sensitiveConfirmed, setSensitiveConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targetPath = file ? joinSftpPath(currentPath, file.name) : null;
  const sensitive = targetPath
    ? isSensitiveSftpUploadPath(currentPath, file?.name ?? "")
    : false;
  const authorizedKeys = targetPath
    ? isAuthorizedKeysSftpPath(targetPath)
    : false;
  const upload = useMutation({
    mutationFn: async (selected: File) => {
      const path = joinSftpPath(currentPath, selected.name);
      await uploadSftpFile(serverId, path, selected, sensitive);
      return { name: selected.name, path };
    },
    onSuccess: async ({ name }) => {
      await queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-sftp", serverId],
      });
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_sftp_upload_success({ name }),
      });
      onClose();
    },
    onError: (cause) => {
      setError(errorCodeOf(cause));
    },
  });

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (!file) {
      setError(m.admin_proxies_servers_sftp_upload_no_file());
      return;
    }
    if (authorizedKeys) return;
    if (sensitive && !sensitiveConfirmed) {
      setError("sensitive_confirmation_required");
      return;
    }
    upload.mutate(file);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !upload.isPending) onClose();
      }}
    >
      <DialogPopup>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>
              {m.admin_proxies_servers_sftp_upload_title()}
            </DialogTitle>
            <DialogDescription>
              {m.admin_proxies_servers_sftp_upload_description({
                path: currentPath,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-2">
            <Label htmlFor="sftp-upload-file">
              {m.admin_proxies_servers_sftp_upload_file()}
            </Label>
            <Input
              id="sftp-upload-file"
              name="file"
              type="file"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setSensitiveConfirmed(false);
                setError(null);
              }}
            />
            {file ? (
              <p className="text-xs text-muted-foreground">
                {m.admin_proxies_servers_sftp_upload_selected({
                  name: file.name,
                  size: formatBytes(file.size),
                })}
              </p>
            ) : null}
            {authorizedKeys ? (
              <Alert variant="warning">
                <ShieldAlertIcon aria-hidden />
                <AlertTitle>
                  {m.admin_proxies_servers_sftp_sensitive_authorized_keys_title()}
                </AlertTitle>
                <AlertDescription>
                  {m.admin_proxies_servers_sftp_upload_authorized_keys_blocked()}
                </AlertDescription>
              </Alert>
            ) : sensitive ? (
              <>
                <Alert variant="warning">
                  <ShieldAlertIcon aria-hidden />
                  <AlertTitle>
                    {m.admin_proxies_servers_sftp_sensitive_title()}
                  </AlertTitle>
                  <AlertDescription>
                    {m.admin_proxies_servers_sftp_sensitive_upload_description()}
                  </AlertDescription>
                </Alert>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={sensitiveConfirmed}
                    onCheckedChange={(checked) => {
                      setSensitiveConfirmed(checked === true);
                      setError(null);
                    }}
                  />
                  <span>
                    {m.admin_proxies_servers_sftp_sensitive_upload_confirm()}
                  </span>
                </label>
              </>
            ) : null}
            {error ? (
              <p className="text-xs text-destructive-foreground" role="alert">
                {error === "sensitive_confirmation_required"
                  ? m.admin_proxies_servers_sftp_sensitive_upload_required()
                  : m.admin_proxies_servers_sftp_upload_error_code({
                      code: error,
                    })}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              disabled={upload.isPending}
              render={<Button variant="ghost" />}
            >
              {m.admin_proxies_servers_form_cancel()}
            </DialogClose>
            <Button
              type="submit"
              loading={upload.isPending}
              disabled={
                !file || authorizedKeys || (sensitive && !sensitiveConfirmed)
              }
            >
              <UploadIcon aria-hidden />
              {m.admin_proxies_servers_sftp_action_upload()}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function SftpEditorDialog({
  serverId,
  entry,
  onClose,
}: {
  serverId: string;
  entry: SshSftpEntry;
  onClose(): void;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const fileQuery = useQuery({
    queryKey: ["admin", "ssh-sftp-read", serverId, entry.path],
    queryFn: () => readSftpText(serverId, entry.path),
    retry: false,
  });
  const [text, setText] = useState("");
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [sensitiveConfirmed, setSensitiveConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const authorizedKeys = isAuthorizedKeysSftpPath(entry.path);
  const sensitive = entry.sensitive || fileQuery.data?.sensitive === true;

  useEffect(() => {
    if (!fileQuery.data || loadedPath === entry.path) return;
    setText(fileQuery.data.text);
    setLoadedPath(entry.path);
  }, [entry.path, fileQuery.data, loadedPath]);

  const save = useMutation({
    mutationFn: () => writeSftpText(serverId, entry.path, text, sensitive),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-sftp", serverId],
      });
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_sftp_editor_save_success({
          name: entry.name,
        }),
      });
      onClose();
    },
    onError: (cause) => {
      setError(errorCodeOf(cause));
    },
  });

  const dirty = loadedPath === entry.path && text !== fileQuery.data?.text;

  const requestClose = useLockFn(async () => {
    if (save.isPending) return;
    if (dirty) {
      const discard = await Confirm.call({
        title: m.admin_proxies_servers_sftp_editor_discard_title(),
        description: m.admin_proxies_servers_sftp_editor_discard_description({
          name: entry.name,
        }),
        confirmLabel: m.admin_proxies_servers_sftp_editor_discard_confirm(),
        cancelLabel: m.admin_proxies_servers_form_cancel(),
        destructive: true,
      });
      if (!discard) return;
    }
    onClose();
  });

  const requestSave = useLockFn(async () => {
    if (!dirty || save.isPending) return;
    if (sensitive && !sensitiveConfirmed) return;
    setError(null);
    if (sensitive) {
      const confirmed = await Confirm.call({
        title: m.admin_proxies_servers_sftp_editor_save_confirm_title(),
        description:
          m.admin_proxies_servers_sftp_editor_save_confirm_description({
            name: entry.name,
          }),
        confirmLabel: m.admin_proxies_servers_sftp_editor_save(),
        cancelLabel: m.admin_proxies_servers_form_cancel(),
        destructive: true,
      });
      if (!confirmed) return;
    }
    save.mutate();
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) void requestClose();
      }}
    >
      <DialogPopup className="max-w-3xl" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {m.admin_proxies_servers_sftp_editor_title({ name: entry.name })}
          </DialogTitle>
          <DialogDescription>
            {m.admin_proxies_servers_sftp_editor_description()}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          {sensitive ? (
            <Alert variant="warning">
              <ShieldAlertIcon aria-hidden />
              <AlertTitle>
                {m.admin_proxies_servers_sftp_sensitive_title()}
              </AlertTitle>
              <AlertDescription>
                {m.admin_proxies_servers_sftp_sensitive_description()}
              </AlertDescription>
            </Alert>
          ) : null}
          {authorizedKeys ? (
            <Alert variant="warning">
              <ShieldAlertIcon aria-hidden />
              <AlertTitle>
                {m.admin_proxies_servers_sftp_sensitive_authorized_keys_title()}
              </AlertTitle>
              <AlertDescription>
                {m.admin_proxies_servers_sftp_sensitive_authorized_keys_description()}
              </AlertDescription>
            </Alert>
          ) : null}
          {fileQuery.isPending ? (
            <div className="flex flex-col gap-2" role="status" aria-busy="true">
              <Skeleton className="h-3 w-32" />
              <Skeleton className="h-64 w-full" />
            </div>
          ) : fileQuery.isError || !fileQuery.data ? (
            <Alert variant="error">
              <ShieldAlertIcon aria-hidden />
              <AlertTitle>
                {m.admin_proxies_servers_sftp_editor_error({
                  code: errorCodeOf(fileQuery.error),
                })}
              </AlertTitle>
            </Alert>
          ) : (
            <div className="flex flex-col gap-2">
              <Label htmlFor="sftp-editor-text">
                {m.admin_proxies_servers_sftp_editor_text_label()}
              </Label>
              <Textarea
                id="sftp-editor-text"
                name="text"
                className="min-h-80 font-mono text-xs"
                value={text}
                spellCheck={false}
                onChange={(event) => {
                  setText(event.target.value);
                  setError(null);
                }}
              />
              {dirty ? (
                <Badge variant="warning" size="sm" className="self-start">
                  {m.admin_proxies_servers_sftp_editor_unsaved()}
                </Badge>
              ) : null}
            </div>
          )}
          {sensitive && fileQuery.data ? (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={sensitiveConfirmed}
                onCheckedChange={(checked) =>
                  setSensitiveConfirmed(checked === true)
                }
              />
              <span>{m.admin_proxies_servers_sftp_sensitive_confirm()}</span>
            </label>
          ) : null}
          {error ? (
            <p className="text-xs text-destructive-foreground" role="alert">
              {m.admin_proxies_servers_sftp_editor_save_error({
                name: entry.name,
                code: error,
              })}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={save.isPending}
            onClick={() => void requestClose()}
          >
            {m.admin_proxies_servers_sftp_editor_close()}
          </Button>
          <Button
            loading={save.isPending}
            disabled={
              !dirty || !fileQuery.data || (sensitive && !sensitiveConfirmed)
            }
            onClick={() => void requestSave()}
          >
            {m.admin_proxies_servers_sftp_editor_save()}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ServerSftpPanel({
  server,
}: {
  server: ServerDTO;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const profileQuery = useQuery({
    queryKey: ["admin", "ssh-profile", server.id],
    queryFn: () => getSshProfile({ data: { serverId: server.id } }),
    retry: false,
  });
  const [path, setPath] = useState("~");
  const [nameDialog, setNameDialog] = useState<
    { kind: "mkdir" } | { kind: "rename"; entry: SshSftpEntry } | null
  >(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [editorEntry, setEditorEntry] = useState<SshSftpEntry | null>(null);

  const profile = profileQuery.data;
  const canUseSftp =
    server.enabled &&
    profile?.sshEnabled === true &&
    profile.connectionMode === "direct";
  const listQuery = useQuery({
    queryKey: ["admin", "ssh-sftp", server.id, path],
    queryFn: () => listSftpDirectory(server.id, path),
    enabled: canUseSftp,
    retry: false,
  });

  const deleteEntry = useMutation({
    mutationFn: (entry: SshSftpEntry) =>
      mutateSshSftpEntryFn({
        data: {
          serverId: server.id,
          op: "delete",
          path: entry.path,
          directory: entry.type === "directory",
          confirmSensitive: entry.sensitive,
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["admin", "ssh-sftp", server.id],
      });
      toastManager.add({
        type: "success",
        title: m.admin_proxies_servers_sftp_delete_success(),
      });
    },
    onError: (cause) => {
      toastManager.add({
        type: "error",
        title: m.admin_proxies_servers_sftp_mutation_error({
          code: errorCodeOf(cause),
        }),
      });
    },
  });

  const currentPath = listQuery.data?.path ?? path;
  const home = listQuery.data?.home ?? "";
  const crumbs = home
    ? sftpBreadcrumbs(home, currentPath)
    : sftpBreadcrumbs("/", currentPath);
  const parent = sftpParentPath(currentPath);
  const entries = listQuery.data
    ? [...listQuery.data.entries].sort((left, right) => {
        if (left.type === "directory" && right.type !== "directory") return -1;
        if (left.type !== "directory" && right.type === "directory") return 1;
        return left.name.localeCompare(right.name);
      })
    : [];

  const requestDelete = async (entry: SshSftpEntry) => {
    const ok = await Confirm.call({
      title: m.admin_proxies_servers_sftp_delete_title({ name: entry.name }),
      description: entry.sensitive
        ? m.admin_proxies_servers_sftp_sensitive_description()
        : m.admin_proxies_servers_sftp_delete_description({
            kind:
              entry.type === "directory"
                ? m.admin_proxies_servers_sftp_kind_directory()
                : entry.type === "symlink"
                  ? m.admin_proxies_servers_sftp_kind_symlink()
                  : entry.type === "file"
                    ? m.admin_proxies_servers_sftp_kind_file()
                    : m.admin_proxies_servers_sftp_kind_other(),
          }),
      confirmLabel: m.admin_proxies_servers_sftp_action_delete(),
      cancelLabel: m.admin_proxies_servers_form_cancel(),
      destructive: true,
      onConfirm: () => deleteEntry.mutateAsync(entry),
    });
    return ok;
  };

  if (profileQuery.isPending) {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-files`}
        className="[--page-header-h:0px]"
      >
        <PageToolbar>
          <Skeleton className="h-4 w-44" />
          <Skeleton className="ms-auto h-7 w-28" />
        </PageToolbar>
        <TableSkeleton rows={8} columns={5} />
      </WorkspaceViewport>
    );
  }

  if (profileQuery.isError || !profile) {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-files`}
        className="[--page-header-h:0px]"
      >
        <PageContent>
          <SftpUnavailable
            serverId={server.id}
            title={m.admin_proxies_servers_sftp_profile_missing_title()}
            description={m.admin_proxies_servers_sftp_profile_missing_description()}
          />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  if (!server.enabled || !profile.sshEnabled) {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-files`}
        className="[--page-header-h:0px]"
      >
        <PageContent>
          <SftpUnavailable
            serverId={server.id}
            title={m.admin_proxies_servers_sftp_profile_disabled_title()}
            description={m.admin_proxies_servers_sftp_profile_disabled_description()}
          />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  if (profile.connectionMode !== "direct") {
    return (
      <WorkspaceViewport
        scrollId={`server-${server.id}-files`}
        className="[--page-header-h:0px]"
      >
        <PageContent>
          <SftpUnavailable
            serverId={server.id}
            title={m.admin_proxies_servers_sftp_direct_required_title()}
            description={m.admin_proxies_servers_sftp_direct_required_description()}
          />
        </PageContent>
      </WorkspaceViewport>
    );
  }

  const loading = listQuery.isPending && !listQuery.data;
  const error = listQuery.isError && !listQuery.data;

  return (
    <WorkspaceViewport
      scrollId={`server-${server.id}-files`}
      className="[--page-header-h:0px]"
    >
      <PageToolbar>
        {parent ? (
          <Button
            size="xs"
            variant="ghost"
            aria-label={m.admin_proxies_servers_sftp_action_up()}
            onClick={() => setPath(parent)}
          >
            <ArrowUpIcon aria-hidden />
            <span className="max-lg:sr-only">
              {m.admin_proxies_servers_sftp_action_up()}
            </span>
          </Button>
        ) : null}
        <div className="min-w-0 flex-1">
          <SftpBreadcrumbs crumbs={crumbs} onNavigate={setPath} />
        </div>
        <span className="truncate text-xs text-muted-foreground max-xl:hidden">
          {m.admin_proxies_servers_sftp_login_user({
            user: profile.username,
          })}
        </span>
        <Button
          size="xs"
          variant="ghost"
          loading={listQuery.isFetching}
          onClick={() => void listQuery.refetch()}
        >
          <RefreshCwIcon aria-hidden />
          <span className="max-lg:sr-only">
            {m.admin_proxies_servers_sftp_action_refresh()}
          </span>
        </Button>
        <Button size="xs" variant="outline" onClick={() => setUploadOpen(true)}>
          <UploadIcon aria-hidden />
          <span className="max-sm:sr-only">
            {m.admin_proxies_servers_sftp_action_upload()}
          </span>
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() => setNameDialog({ kind: "mkdir" })}
        >
          <FolderPlusIcon aria-hidden />
          <span className="max-sm:sr-only">
            {m.admin_proxies_servers_sftp_action_new_folder()}
          </span>
        </Button>
      </PageToolbar>

      {loading ? (
        <TableSkeleton rows={8} columns={5} />
      ) : error ? (
        <PageContent>
          <Alert variant="error">
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              {m.admin_proxies_servers_sftp_error_title()}
            </AlertTitle>
            <AlertDescription>
              <span>
                {m.admin_proxies_servers_sftp_error_code({
                  code: errorCodeOf(listQuery.error),
                })}
              </span>
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => void listQuery.refetch()}
              >
                {m.admin_proxies_servers_sftp_action_refresh()}
              </Button>
            </AlertDescription>
          </Alert>
        </PageContent>
      ) : entries.length === 0 ? (
        <PageContent>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {m.admin_proxies_servers_sftp_empty_title()}
              </EmptyTitle>
              <EmptyDescription>
                {m.admin_proxies_servers_sftp_empty_description()}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setUploadOpen(true)}
              >
                <UploadIcon aria-hidden />
                {m.admin_proxies_servers_sftp_action_upload()}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setNameDialog({ kind: "mkdir" })}
              >
                <FolderPlusIcon aria-hidden />
                {m.admin_proxies_servers_sftp_action_new_folder()}
              </Button>
            </EmptyContent>
          </Empty>
        </PageContent>
      ) : (
        <Table variant="pane">
          <TableCaption className="sr-only">
            {m.admin_proxies_servers_sftp_table_caption({
              path: currentPath,
            })}
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">
                {m.admin_proxies_servers_sftp_columns_name()}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {m.admin_proxies_servers_sftp_columns_size()}
              </TableHead>
              <TableHead scope="col">
                {m.admin_proxies_servers_sftp_columns_mode()}
              </TableHead>
              <TableHead scope="col">
                {m.admin_proxies_servers_sftp_columns_modified()}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {m.admin_proxies_servers_sftp_columns_actions()}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map((entry) => {
              const directory = entry.type === "directory";
              const editable = isEditableSftpFile(entry);
              return (
                <TableRow key={sftpEntryKey(entry)}>
                  <TableCell className="max-w-96">
                    <div className="flex min-w-0 items-center gap-2">
                      {directory ? (
                        <FolderIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      ) : editable ? (
                        <FileTextIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      ) : (
                        <FileIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      )}
                      {directory ? (
                        <button
                          type="button"
                          className="truncate rounded-sm text-start transition-colors outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/24"
                          aria-label={m.admin_proxies_servers_sftp_action_open_directory(
                            { name: entry.name },
                          )}
                          onClick={() =>
                            setPath(joinSftpPath(currentPath, entry.name))
                          }
                        >
                          {entry.name}
                        </button>
                      ) : (
                        <span className="truncate">{entry.name}</span>
                      )}
                      {entry.sensitive ? (
                        <Badge variant="warning" size="sm" className="shrink-0">
                          {m.admin_proxies_servers_sftp_sensitive_badge()}
                        </Badge>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {entry.type === "file" && entry.size !== null
                      ? formatBytes(entry.size)
                      : "—"}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {formatSftpMode(entry.mode)}
                  </TableCell>
                  <TableCell className="font-mono text-xs tabular-nums">
                    {entry.modifiedAt ? formatDateTime(entry.modifiedAt) : "—"}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      {!directory && editable ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setEditorEntry(entry)}
                        >
                          {m.admin_proxies_servers_sftp_action_edit()}
                        </Button>
                      ) : null}
                      {!directory ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          render={
                            <a
                              href={sftpUrl(server.id, "download", entry.path)}
                              download={entry.name}
                            />
                          }
                        >
                          {m.admin_proxies_servers_sftp_action_download()}
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setNameDialog({ kind: "rename", entry })}
                      >
                        {m.admin_proxies_servers_sftp_action_rename()}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        loading={
                          deleteEntry.isPending &&
                          deleteEntry.variables?.path === entry.path
                        }
                        onClick={() => void requestDelete(entry)}
                      >
                        {m.admin_proxies_servers_sftp_action_delete()}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {nameDialog ? (
        <SftpNameDialog
          key={
            nameDialog.kind === "rename"
              ? `${nameDialog.entry.path}:rename`
              : `${currentPath}:mkdir`
          }
          kind={nameDialog.kind}
          entry={nameDialog.kind === "rename" ? nameDialog.entry : undefined}
          currentPath={currentPath}
          serverId={server.id}
          onClose={() => setNameDialog(null)}
        />
      ) : null}
      {uploadOpen ? (
        <SftpUploadDialog
          serverId={server.id}
          currentPath={currentPath}
          onClose={() => setUploadOpen(false)}
        />
      ) : null}
      {editorEntry ? (
        <SftpEditorDialog
          key={editorEntry.path}
          serverId={server.id}
          entry={editorEntry}
          onClose={() => setEditorEntry(null)}
        />
      ) : null}
    </WorkspaceViewport>
  );
}
