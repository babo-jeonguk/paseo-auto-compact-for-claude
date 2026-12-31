import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/react-native";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { compactSettings } from "../../shared/settings";
import { isDenied, NO_ACCESS } from "../common/access";
import { listRpc } from "../../shared/rpc";
import { useReport } from "../common/report";
import { settingsFields } from "./settings-fields";
import { changeSetting, type NumberKey, type ReadySettings } from "./settings-save";
import { settingsListQuery } from "./settings-list";
import { useStateChanges } from "../sync/state-events";
import { useSurfaceActive } from "../common/surface";

const fields = settingsFields();

function NumberSetting({
  label,
  hint,
  name,
  current,
  unit,
  disabled,
  theme,
}: {
  label: string;
  hint?: string;
  name: NumberKey;
  current: ReadySettings;
  unit?: string;
  disabled: boolean;
  theme: PluginSurfaceProps["theme"];
}) {
  const value = current.values[name];
  const field = fields[name];
  const [editing, setEditing] = useState(false);
  const formatted = field.format(value);
  const [text, setText] = useState(formatted);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const report = useReport();
  useEffect(() => {
    if (!editing) setText(formatted);
  }, [formatted, editing]);
  const parsed = field.parse(text);
  const { colors } = theme;
  const cancel = () => {
    setEditing(false);
    setError(null);
  };
  function commit() {
    if (parsed === null || disabled || saving) return;
    if (parsed === value) {
      cancel();
      return;
    }
    setError(null);
    changeSetting(current, {
      key: name,
      value: parsed,
      label,
      editor: { setSaving, setEditing, setError },
    }, toast, report);
  }
  const iconButton = {
    width: 32,
    height: 32,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    borderRadius: 6,
  };
  return (
    <SettingsRow
      label={label}
      hint={hint}
      error={error ?? (editing && parsed === null ? field.outOfRange : null)}
    >
      {editing ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <TextInput
            accessibilityLabel={label}
            value={text}
            onChangeText={(next) => {
              setText(next);
              setError(null);
            }}
            keyboardType={field.keyboardType}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            autoFocus
            selectTextOnFocus
            editable={!disabled && !saving}
            onSubmitEditing={() => {
              commit();
            }}
            onKeyPress={(event) => {
              if (event.nativeEvent.key === "Escape" && !saving) cancel();
            }}
            style={{
              width: 92,
              color: colors.foreground,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 6,
              fontSize: 14,
              fontVariant: ["tabular-nums"],
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Cancel ${label}`}
            disabled={saving}
            onPress={cancel}
            hitSlop={4}
            style={iconButton}
          >
            <Icon name="X" size={16} color={colors.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Save ${label}`}
            disabled={parsed === null || disabled || saving}
            onPress={() => {
              commit();
            }}
            style={[
              iconButton,
              {
                backgroundColor: colors.accent,
                opacity: parsed === null || disabled || saving ? 0.4 : 1,
              },
            ]}
          >
            <Icon name="Check" size={16} color={colors.accentForeground} />
          </Pressable>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Edit ${label}, ${formatted}${
            unit ? ` ${unit}` : ""
          }`}
          disabled={disabled}
          hitSlop={8}
          onPress={() => {
            setText(formatted);
            setEditing(true);
          }}
          style={({ pressed }) => ({
            minHeight: 32,
            justifyContent: "center",
            paddingHorizontal: 4,
            borderRadius: 4,
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: disabled ? 0.5 : 1,
          })}
        >
          <Text
            style={{
              color: colors.foreground,
              fontSize: 14,
              fontVariant: ["tabular-nums"],
              textDecorationLine: "underline",
              textDecorationStyle: "dotted",
              textDecorationColor: colors.foregroundMuted,
            }}
          >
            {formatted}
            {unit ? ` ${unit}` : ""}
          </Text>
        </Pressable>
      )}
    </SettingsRow>
  );
}

export function CompactSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(compactSettings);
  const list = useRpc(listRpc);
  const toast = useToast();
  const report = useReport();
  const live = useStateChanges({ hostId: host.id });
  const active = useSurfaceActive();
  const query = useQuery(settingsListQuery({
    hostId: host.id,
    read: () => list({}),
    live,
    active,
  }));
  // A cached list or settings value does not prove who opened this view.
  const answer = query.isFetchedAfterMount && !query.isError ? query.data : undefined;
  const denied = isDenied(answer);
  const listing = denied ? undefined : answer;
  const manager = !!listing || (denied && answer.manage);
  const [verified, setVerified] = useState<typeof list | null>(null);
  const latest = useRef({ settings, report, query });
  latest.current = { settings, report, query };
  const lastList = useRef(list);
  useEffect(() => {
    setVerified(null);
    if (!active) return;
    const changed = lastList.current !== list;
    lastList.current = list;
    let current = true;
    const verify = async () => {
      // The host key survives a change of RPC context. Obtain a new answer
      // there before relying on the independent settings read.
      if (changed) {
        const fresh = await latest.current.query.refetch();
        if (!current || fresh.isError || !fresh.data || (isDenied(fresh.data) && !fresh.data.manage)) return;
      }
      if (!manager) return;
      await latest.current.settings.reload();
      if (current) setVerified(() => list);
    };
    verify().catch((error: unknown) => latest.current.report("settings reload", error));
    return () => { current = false; };
  }, [active, manager, list, host.id]);
  const providers = [...(listing?.providers ?? [])].sort(
    (a, b) =>
      Number(b.id === "claude") - Number(a.id === "claude") ||
      a.label.localeCompare(b.label)
  );
  const pending = new Map<string, number>();
  for (const row of listing?.rows ?? [])
    if (row.status === "scheduled" && row.enabled)
      pending.set(row.provider, (pending.get(row.provider) ?? 0) + 1);
  return (
    <ScrollView
      contentContainerStyle={{
        padding: 24,
        gap: 16,
        maxWidth: 600,
        width: "100%",
        alignSelf: "center",
      }}
      keyboardShouldPersistTaps="handled"
    >
      {!manager && (denied || query.isError) ? (
        <SettingsSection title="Settings">
          <SettingsCard>
            <SettingsAction
              label={denied ? NO_ACCESS : "Couldn’t load settings"}
              actionLabel="Retry"
              onPress={() => {
                query.refetch().catch(error => report("settings providers", error));
              }}
            />
          </SettingsCard>
        </SettingsSection>
      ) : !manager || verified !== list || !active ? (
        <Text style={{ color: theme.colors.foreground }}>Loading settings…</Text>
      ) : settings.status === "ready" ? (
        <View style={{ gap: 16 }}>
          <SettingsSection title="Automation">
            <SettingsCard>
              <SettingsSwitch
                label="Auto compact"
                value={settings.values.enabled}
                disabled={settings.saving}
                onValueChange={(enabled) => {
                  changeSetting(
                    settings,
                    { key: "enabled", value: enabled },
                    toast,
                    report
                  );
                }}
              />
              <NumberSetting
                label="Token threshold"
                name="threshold"
                current={settings}
                disabled={settings.saving}
                theme={theme}
              />
              <NumberSetting
                label="Idle delay"
                hint="After the last reply"
                name="idleMinutes"
                current={settings}
                unit="min"
                disabled={settings.saving}
                theme={theme}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="Claude">
            <SettingsCard>
              {denied ? (
                <SettingsAction
                  label={NO_ACCESS}
                  actionLabel="Retry"
                  onPress={() => {
                    query.refetch().catch(error => report("settings providers", error));
                  }}
                />
              ) : query.isPending ? (
                <SettingsRow label="Loading providers…" />
              ) : providers.length === 0 ? (
                <SettingsRow label="No Claude providers" />
              ) : (
                providers.map((provider) => {
                  const on = !settings.values.disabledProviders.includes(
                    provider.id
                  );
                  const count = pending.get(provider.id) ?? 0;
                  return (
                    <SettingsSwitch
                      key={provider.id}
                      label={provider.label}
                      hint={[provider.id, count ? `${count} scheduled` : null]
                        .filter(Boolean)
                        .join(" · ")}
                      value={on}
                      disabled={settings.saving}
                      onValueChange={(enabled) => {
                        changeSetting(
                          settings,
                          {
                            key: "provider",
                            id: provider.id,
                            label: provider.label,
                            value: enabled,
                          },
                          toast,
                          report
                        );
                      }}
                    />
                  );
                })
              )}
            </SettingsCard>
          </SettingsSection>
          {settings.saveError ? (
            <Text
              accessibilityRole="alert"
              style={{ color: theme.colors.statusDanger }}
            >
              {settings.saveError}
            </Text>
          ) : null}
        </View>
      ) : settings.status === "loading" ? (
        <Text style={{ color: theme.colors.foreground }}>
          Loading settings…
        </Text>
      ) : (
        <SettingsSection title="Settings">
          <SettingsCard>
            <SettingsAction
              label="Couldn’t load settings"
              hint={settings.error}
              actionLabel="Retry"
              onPress={() => {
                settings.reload().catch(error => report("settings reload", error));
              }}
            />
            {settings.status === "invalid" ? (
              <SettingsAction
                label="Reset settings"
                hint={fields.resetHint}
                actionLabel="Reset"
                disabled={settings.saving}
                onPress={() => {
                  settings.reset().catch(error => report("settings reset", error));
                }}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      )}
    </ScrollView>
  );
}
