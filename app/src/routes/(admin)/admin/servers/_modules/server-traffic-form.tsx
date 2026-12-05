import { isValidTimeZone } from "@blossom/domain/server-traffic";
import type { AnyFieldApi } from "@tanstack/react-form";
import { PlusIcon } from "lucide-react";
import type React from "react";
import { useState } from "react";

import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxValue,
} from "@/components/ui/combobox";
import { Confirm } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useLockFn } from "@/hooks/use-lock-fn";
import { formatBytes } from "@/lib/format";
import {
  parseResetDay,
  parseWarningThresholds,
  resetDayRange,
  TRAFFIC_QUOTA_UNITS,
  timeZoneOptions,
  type ServerTrafficFormValues,
  type TrafficQuotaUnit,
} from "@/lib/server-traffic-form";
import type { ServerTrafficDTO } from "@/lib/server-traffic-schema";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";

import type { useServerTrafficFormController } from "./use-server-traffic-form";
import {
  interfaceOptions,
  type ServerTrafficInterfaceOption,
} from "./use-server-traffic-form";

type TrafficController = ReturnType<typeof useServerTrafficFormController>;

const BILLING_COPY = {
  bidirectional: {
    label: m.admin_servers_traffic_billing_bidirectional,
    hint: m.admin_servers_traffic_billing_bidirectional_description,
  },
  outbound: {
    label: m.admin_servers_traffic_billing_outbound,
    hint: m.admin_servers_traffic_billing_outbound_description,
  },
  inbound: {
    label: m.admin_servers_traffic_billing_inbound,
    hint: m.admin_servers_traffic_billing_inbound_description,
  },
  max_direction: {
    label: m.admin_servers_traffic_billing_max_direction,
    hint: m.admin_servers_traffic_billing_max_direction_description,
  },
} as const;

const RESET_LABELS = {
  monthly: m.admin_servers_traffic_reset_monthly,
  weekly: m.admin_servers_traffic_reset_weekly,
  fixed_days: m.admin_servers_traffic_reset_fixed_days,
  none: m.admin_servers_traffic_reset_none_option,
} as const;

const EXHAUSTED_LABELS = {
  suspend: m.admin_servers_traffic_exhausted_suspend,
  notify_only: m.admin_servers_traffic_exhausted_notify_only,
} as const;

const WEEKDAY_LABELS = {
  1: m.admin_servers_traffic_weekday_monday,
  2: m.admin_servers_traffic_weekday_tuesday,
  3: m.admin_servers_traffic_weekday_wednesday,
  4: m.admin_servers_traffic_weekday_thursday,
  5: m.admin_servers_traffic_weekday_friday,
  6: m.admin_servers_traffic_weekday_saturday,
  7: m.admin_servers_traffic_weekday_sunday,
} as const;

const WEEKDAY_VALUES = [1, 2, 3, 4, 5, 6, 7] as const;
const THRESHOLD_VALUES = Array.from({ length: 99 }, (_, index) => index + 1);

function resetDayCopy(period: ServerTrafficFormValues["resetPeriod"]): {
  label: string;
  hint: string;
  kind: "day" | "weekday";
} | null {
  switch (period) {
    case "monthly":
      return {
        label: m.admin_servers_traffic_reset_day_of_month(),
        hint: m.admin_servers_traffic_reset_day_monthly_hint(),
        kind: "day",
      };
    case "weekly":
      return {
        label: m.admin_servers_traffic_reset_weekday(),
        hint: m.admin_servers_traffic_reset_day_weekly_hint(),
        kind: "weekday",
      };
    case "fixed_days":
      return {
        label: m.admin_servers_traffic_reset_interval_days(),
        hint: m.admin_servers_traffic_reset_day_fixed_hint(),
        kind: "day",
      };
    case "none":
      return null;
  }
}

function fieldError(field: AnyFieldApi): string | null {
  for (const error of field.state.meta.errors) {
    if (typeof error === "string" && error.length > 0) return error;
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      typeof error.message === "string"
    ) {
      return error.message;
    }
  }
  return null;
}

function fieldInvalid(field: AnyFieldApi): boolean {
  return field.state.meta.errors.length > 0;
}

function TrafficFieldError({
  field,
}: {
  field: AnyFieldApi;
}): React.ReactElement | null {
  const message = fieldError(field);
  if (message === null) return null;
  return (
    <p className="text-xs text-destructive-foreground" role="alert">
      {message}
    </p>
  );
}

/**
 * Settings section for one server's traffic quota. The route mounts this only
 * after `useServerTraffic` settles, so the form starts from the stored DTO or
 * the documented no-quota defaults. Rendering and layout stay flat: the
 * existing Settings card supplies the single container.
 */
export function ServerTrafficForm({
  traffic,
  controller,
}: {
  traffic: ServerTrafficDTO | null;
  controller: TrafficController;
}): React.ReactElement {
  const { form, mutations } = controller;
  const [interfaceDraft, setInterfaceDraft] = useState("");
  const [customInterfaces, setCustomInterfaces] = useState<
    ServerTrafficInterfaceOption[]
  >([]);
  const isEdit = traffic !== null;
  const options = [...interfaceOptions(traffic)];
  for (const row of customInterfaces) {
    if (!options.some((option) => option.name === row.name)) {
      options.push(row);
    }
  }
  const zones = timeZoneOptions(traffic?.config.resetTimezone);

  const removeQuota = useLockFn(async () => {
    await Confirm.call({
      title: m.admin_servers_traffic_remove_title(),
      description: m.admin_servers_traffic_remove_description(),
      confirmLabel: m.admin_servers_traffic_remove_confirm(),
      cancelLabel: m.admin_servers_traffic_cancel(),
      destructive: true,
      onConfirm: async () => {
        const result = await mutations.remove.mutateAsync();
        if (!result.ok) throw new Error(result.reason);
      },
    });
  });

  const addInterface = (current: string[]) => {
    const name = interfaceDraft.trim();
    if (!name) return;
    if (!options.some((row) => row.name === name)) {
      setCustomInterfaces((rows) => [
        ...rows,
        {
          name,
          isDefaultPhysical: false,
          rxBytes: null,
          txBytes: null,
        },
      ]);
    }
    if (!current.includes(name)) {
      form.setFieldValue("monitoredInterfaces", [...current, name]);
    }
    setInterfaceDraft("");
  };

  return (
    <section
      aria-label={m.admin_servers_traffic_settings_title()}
      className="flex flex-col gap-5"
      data-slot="server-traffic-form"
    >
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <form.Field name="amount">
          {(field) => (
            <Field invalid={fieldInvalid(field)}>
              <FieldLabel>{m.admin_servers_traffic_field_quota()}</FieldLabel>
              <Input
                inputMode="decimal"
                value={field.state.value}
                onValueChange={(value) => field.handleChange(value)}
                onBlur={field.handleBlur}
              />
              <TrafficFieldError field={field} />
            </Field>
          )}
        </form.Field>
        <form.Field name="unit">
          {(field) => (
            <Field>
              <FieldLabel>{m.admin_servers_traffic_field_unit()}</FieldLabel>
              <Select
                value={field.state.value}
                onValueChange={(value) =>
                  field.handleChange(value as TrafficQuotaUnit)
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRAFFIC_QUOTA_UNITS.map((unit) => (
                    <SelectItem key={unit} value={unit}>
                      {unit}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </form.Field>
      </div>

      <form.Field name="billingMode">
        {(field) => (
          <Field>
            <FieldLabel>
              {m.admin_servers_traffic_field_billing_mode()}
            </FieldLabel>
            <Select
              value={field.state.value}
              onValueChange={(value) =>
                field.handleChange(value as keyof typeof BILLING_COPY)
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(BILLING_COPY).map(([mode, copy]) => (
                  <SelectItem key={mode} value={mode}>
                    <span className="flex flex-col">
                      <span>{copy.label()}</span>
                      <span className="text-xs text-muted-foreground">
                        {copy.hint()}
                      </span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              {BILLING_COPY[field.state.value].hint()}
            </FieldDescription>
          </Field>
        )}
      </form.Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <form.Field name="multiplier">
          {(field) => (
            <Field invalid={fieldInvalid(field)}>
              <FieldLabel>
                {m.admin_servers_traffic_field_multiplier()}
              </FieldLabel>
              <Input
                inputMode="decimal"
                type="number"
                min={0.000001}
                max={1000}
                value={field.state.value}
                onValueChange={(value) => field.handleChange(value)}
                onBlur={field.handleBlur}
              />
              <FieldDescription>
                {m.admin_servers_traffic_multiplier_hint()}
              </FieldDescription>
              <TrafficFieldError field={field} />
            </Field>
          )}
        </form.Field>
        <form.Field name="interfaceMode">
          {(field) => (
            <Field>
              <FieldLabel>
                {m.admin_servers_traffic_field_interface_mode()}
              </FieldLabel>
              <Select
                value={field.state.value}
                onValueChange={(value) =>
                  field.handleChange(value as "auto" | "explicit")
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">
                    {m.admin_servers_traffic_interface_auto()}
                  </SelectItem>
                  <SelectItem value="explicit">
                    {m.admin_servers_traffic_interface_explicit()}
                  </SelectItem>
                </SelectContent>
              </Select>
              <FieldDescription>
                {field.state.value === "auto"
                  ? m.admin_servers_traffic_interface_auto_hint()
                  : m.admin_servers_traffic_interface_explicit_hint()}
              </FieldDescription>
            </Field>
          )}
        </form.Field>
      </div>

      <form.Subscribe selector={(state) => state.values.interfaceMode}>
        {(interfaceMode) =>
          interfaceMode === "explicit" ? (
            <form.Field name="monitoredInterfaces">
              {(field) => {
                const selected = field.state.value
                  .filter((name) => options.some((row) => row.name === name))
                  .map((name) => options.find((row) => row.name === name))
                  .filter(
                    (row): row is ServerTrafficInterfaceOption =>
                      row !== undefined,
                  );
                return (
                  <Field invalid={fieldInvalid(field)}>
                    <FieldLabel>
                      {m.admin_servers_traffic_field_interfaces()}
                    </FieldLabel>
                    <MonitoredInterfaces
                      options={options}
                      selected={selected}
                      onChange={(rows) =>
                        field.handleChange(rows.map((row) => row.name))
                      }
                    />
                    <div className="flex items-center gap-2">
                      <Input
                        size="sm"
                        maxLength={15}
                        value={interfaceDraft}
                        onValueChange={setInterfaceDraft}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            addInterface(field.state.value);
                          }
                        }}
                        placeholder={m.admin_servers_traffic_interface_name_placeholder()}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => addInterface(field.state.value)}
                      >
                        <PlusIcon />
                        {m.admin_servers_traffic_add_interface()}
                      </Button>
                    </div>
                    <FieldDescription>
                      {m.admin_servers_traffic_interfaces_hint()}
                    </FieldDescription>
                    <TrafficFieldError field={field} />
                  </Field>
                );
              }}
            </form.Field>
          ) : null
        }
      </form.Subscribe>

      <div className="flex flex-col gap-3 border-t pt-4">
        <form.Field name="resetPeriod">
          {(field) => {
            const copy = resetDayCopy(field.state.value);
            return (
              <>
                <Field>
                  <FieldLabel>
                    {m.admin_servers_traffic_field_reset_period()}
                  </FieldLabel>
                  <Select
                    value={field.state.value}
                    onValueChange={(value) => {
                      const period =
                        value as ServerTrafficFormValues["resetPeriod"];
                      field.handleChange(period);
                      const current = form.getFieldValue("resetDay");
                      const range = resetDayRange(period);
                      if (range) {
                        const day = parseResetDay(period, current);
                        if (day === null) {
                          form.setFieldValue("resetDay", String(range.min));
                        }
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Object.entries(RESET_LABELS).map(([value, label]) => (
                        <SelectItem key={value} value={value}>
                          {label()}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                {copy ? (
                  <form.Field name="resetDay">
                    {(dayField) => (
                      <Field invalid={fieldInvalid(dayField)}>
                        <FieldLabel>{copy.label}</FieldLabel>
                        {copy.kind === "weekday" ? (
                          <Select
                            value={dayField.state.value}
                            onValueChange={(value) => {
                              if (value !== null) {
                                dayField.handleChange(value);
                              }
                            }}
                          >
                            <SelectTrigger onBlur={dayField.handleBlur}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {WEEKDAY_VALUES.map((day) => (
                                <SelectItem key={day} value={String(day)}>
                                  {WEEKDAY_LABELS[day]()}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Input
                            inputMode="numeric"
                            value={dayField.state.value}
                            onValueChange={(value) =>
                              dayField.handleChange(value)
                            }
                            onBlur={dayField.handleBlur}
                          />
                        )}
                        <FieldDescription>{copy.hint}</FieldDescription>
                        <TrafficFieldError field={dayField} />
                      </Field>
                    )}
                  </form.Field>
                ) : null}
              </>
            );
          }}
        </form.Field>

        <form.Field name="resetTimezone">
          {(field) => {
            const zoneValid = isValidTimeZone(field.state.value);
            return (
              <Field invalid={!zoneValid}>
                <FieldLabel>
                  {m.admin_servers_traffic_field_timezone()}
                </FieldLabel>
                <TimezoneCombobox
                  options={zones}
                  value={field.state.value}
                  onChange={(value) => field.handleChange(value)}
                  onBlur={field.handleBlur}
                />
                <FieldDescription>
                  {m.admin_servers_traffic_timezone_hint()}
                </FieldDescription>
                {!zoneValid ? (
                  <p
                    className="text-xs text-destructive-foreground"
                    role="alert"
                  >
                    {m.admin_servers_traffic_validation_timezone()}
                  </p>
                ) : null}
              </Field>
            );
          }}
        </form.Field>
      </div>

      <div className="flex flex-col gap-3 border-t pt-4">
        <form.Field name="exhaustedAction">
          {(field) => (
            <Field>
              <FieldLabel>
                {m.admin_servers_traffic_field_exhausted()}
              </FieldLabel>
              <Select
                value={field.state.value}
                onValueChange={(value) =>
                  field.handleChange(value as "suspend" | "notify_only")
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(EXHAUSTED_LABELS).map(([action, label]) => (
                    <SelectItem key={action} value={action}>
                      {label()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldDescription>
                {field.state.value === "suspend"
                  ? m.admin_servers_traffic_exhausted_suspend_hint()
                  : m.admin_servers_traffic_exhausted_notify_hint()}
              </FieldDescription>
            </Field>
          )}
        </form.Field>

        <form.Field name="autoResumeOnReset">
          {(field) => (
            <div className="flex items-start justify-between gap-4">
              <div className="flex flex-col gap-0.5">
                <FieldLabel>
                  {m.admin_servers_traffic_field_auto_resume()}
                </FieldLabel>
                <p className="text-xs text-muted-foreground">
                  {m.admin_servers_traffic_auto_resume_hint()}
                </p>
              </div>
              <Switch
                aria-label={m.admin_servers_traffic_field_auto_resume()}
                checked={field.state.value}
                onCheckedChange={(checked) => field.handleChange(checked)}
              />
            </div>
          )}
        </form.Field>
      </div>

      <form.Field name="warningThresholds">
        {(field) => {
          const thresholds = parseWarningThresholds(field.state.value) ?? [];
          const invalid =
            (field.state.meta.isTouched ||
              field.state.meta.errors.length > 0) &&
            parseWarningThresholds(field.state.value) === null;
          return (
            <Field invalid={invalid}>
              <FieldLabel>
                {m.admin_servers_traffic_field_thresholds()}
              </FieldLabel>
              <Combobox
                autoHighlight
                multiple
                items={THRESHOLD_VALUES}
                value={thresholds}
                onValueChange={(next) => field.handleChange(next.join(", "))}
              >
                <ComboboxChips>
                  <ComboboxValue>
                    {(value: number[]) => (
                      <>
                        {value.map((threshold) => (
                          <ComboboxChip
                            key={threshold}
                            removeProps={{
                              "aria-label":
                                m.admin_servers_traffic_remove_threshold({
                                  value: threshold,
                                }),
                            }}
                          >
                            {threshold}%
                          </ComboboxChip>
                        ))}
                        <ComboboxChipsInput
                          onBlur={field.handleBlur}
                          placeholder={
                            value.length === 0
                              ? m.admin_servers_traffic_thresholds_placeholder()
                              : undefined
                          }
                        />
                      </>
                    )}
                  </ComboboxValue>
                </ComboboxChips>
                <ComboboxPopup>
                  <ComboboxEmpty>
                    {m.admin_servers_traffic_thresholds_no_match()}
                  </ComboboxEmpty>
                  <ComboboxList>
                    {(threshold: number) => (
                      <ComboboxItem key={threshold} value={threshold}>
                        {threshold}%
                      </ComboboxItem>
                    )}
                  </ComboboxList>
                </ComboboxPopup>
              </Combobox>
              <FieldDescription>
                {m.admin_servers_traffic_thresholds_hint()}
              </FieldDescription>
              {invalid ? (
                <p className="text-xs text-destructive-foreground" role="alert">
                  {m.admin_servers_traffic_validation_thresholds()}
                </p>
              ) : null}
            </Field>
          );
        }}
      </form.Field>

      {mutations.saveQuota.isError ? (
        <Alert variant="error">
          <AlertTitle>
            {m.admin_servers_traffic_validation_generic()}
          </AlertTitle>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(isSubmitting) => (
            <Button
              size="sm"
              type="submit"
              form="server-traffic-form"
              loading={isSubmitting}
            >
              {isEdit
                ? m.admin_servers_traffic_save()
                : m.admin_servers_traffic_enable()}
            </Button>
          )}
        </form.Subscribe>
        {isEdit ? (
          <Button
            size="sm"
            variant="destructive-outline"
            onClick={() => void removeQuota()}
          >
            {m.admin_servers_traffic_remove()}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function MonitoredInterfaces({
  options,
  selected,
  onChange,
}: {
  options: ServerTrafficInterfaceOption[];
  selected: ServerTrafficInterfaceOption[];
  onChange: (rows: ServerTrafficInterfaceOption[]) => void;
}): React.ReactElement {
  return (
    <div className="flex w-full flex-wrap gap-1 rounded-lg border border-input bg-background p-1 not-dark:bg-clip-padding dark:bg-input/32">
      {selected.length === 0 ? (
        <span className="px-2 py-1 text-xs text-muted-foreground">
          {m.admin_servers_traffic_interfaces_empty()}
        </span>
      ) : null}
      {options.map((row) => {
        const checked = selected.some((item) => item.name === row.name);
        return (
          <button
            aria-pressed={checked}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors outline-none",
              "focus-visible:ring-2 focus-visible:ring-ring",
              checked
                ? "border-primary/32 bg-primary/8 text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-accent",
            )}
            key={row.name}
            type="button"
            onClick={() => {
              onChange(
                checked
                  ? selected.filter((item) => item.name !== row.name)
                  : [...selected, row],
              );
            }}
          >
            <span className="font-mono">{row.name}</span>
            {row.isDefaultPhysical ? (
              <span className="text-[10px] text-success-foreground">
                {m.admin_servers_traffic_interface_default_badge()}
              </span>
            ) : null}
            <span className="text-muted-foreground tabular-nums">
              {row.rxBytes === null
                ? m.admin_servers_traffic_interface_configured()
                : m.admin_servers_traffic_interface_window({
                    rx: formatBytes(row.rxBytes),
                    tx: formatBytes(row.txBytes ?? 0),
                  })}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function TimezoneCombobox({
  options,
  value,
  onChange,
  onBlur,
}: {
  options: string[];
  value: string;
  onChange: (value: string) => void;
  onBlur: () => void;
}): React.ReactElement {
  return (
    <Combobox
      autoHighlight
      inputValue={value}
      items={options}
      value={value}
      onInputValueChange={(next) => onChange(next)}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next);
      }}
    >
      <ComboboxInput
        onBlur={onBlur}
        placeholder={m.admin_servers_traffic_timezone_placeholder()}
      />
      <ComboboxPopup>
        <ComboboxEmpty>
          {m.admin_servers_traffic_timezone_empty()}
        </ComboboxEmpty>
        <ComboboxList>
          {(zone: string) => (
            <ComboboxItem key={zone} value={zone}>
              {zone}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
