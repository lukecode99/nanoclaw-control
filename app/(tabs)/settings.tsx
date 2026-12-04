/**
 * Settings — switch Nano's model, tune effort, and control the service.
 *
 * Reads the current model and available options from the relay's
 * GET /phone/model, and applies a switch via POST /phone/set-model
 * (host-side `ncl groups config update` + restart — un-gated as owner).
 *
 * System control (POST /phone/kill, POST /phone/restart-service) lets you
 * unstick a frozen turn or reboot the whole NanoClaw service from the phone.
 * It renders even when the model read fails — that's exactly when Nano is
 * most likely wedged and you need the panic buttons.
 *
 * Reuses SecureStore settings from My Browser (browser_relay_url /
 * browser_relay_token). React-19 safe: no defaultProps anywhere.
 */
import { useFocusEffect } from 'expo-router';
import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as SecureStore from 'expo-secure-store';

// ─── Constants ──────────────────────────────────────────────────────────────

const STORE_URL_KEY = 'browser_relay_url';
const STORE_TOKEN_KEY = 'browser_relay_token';

interface ModelOption {
  id: string;
  label: string;
}

interface ModelInfo {
  current: string;
  currentLabel: string;
  options: ModelOption[];
  // Effort toggle (Opus 5). Older relays omit these — treat as absent.
  effort?: string;
  effortLabel?: string;
  effortOptions?: ModelOption[];
  effortSupportedBy?: string[];
}

type ScreenState =
  | { phase: 'loading' }
  | { phase: 'unconfigured' }
  | { phase: 'error'; message: string }
  | { phase: 'data'; info: ModelInfo };

type Notice = { kind: 'ok' | 'warn' | 'err'; text: string } | null;

// ─── Fetch ──────────────────────────────────────────────────────────────────

async function readCreds(): Promise<{ url: string; token: string } | null> {
  const [url, token] = await Promise.all([
    SecureStore.getItemAsync(STORE_URL_KEY),
    SecureStore.getItemAsync(STORE_TOKEN_KEY),
  ]);
  if (!url || !token) return null;
  return { url, token };
}

async function loadModel(): Promise<ScreenState> {
  const creds = await readCreds();
  if (!creds) return { phase: 'unconfigured' };

  const res = await fetch(`${creds.url}/phone/model`, {
    headers: { Authorization: `Bearer ${creds.token}` },
  });
  if (res.status === 404) {
    return { phase: 'error', message: 'Relay is running an older build without model support. Redeploy the relay.' };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const info: ModelInfo = await res.json();
  return { phase: 'data', info };
}

// ─── Main screen ────────────────────────────────────────────────────────────

export default function SettingsScreen() {
  const [state, setState] = useState<ScreenState>({ phase: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [acting, setActing] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      setState(await loadModel());
    } catch (e: unknown) {
      setState({ phase: 'error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (manual) setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  // Generic apply used by both the model and effort pickers — they hit
  // different relay endpoints with the same request/response shape.
  const applyChange = useCallback(
    async (endpoint: string, payload: Record<string, string>, opt: ModelOption, noun: string) => {
      const creds = await readCreds();
      if (!creds) {
        setNotice({ kind: 'err', text: 'Relay not configured.' });
        return;
      }
      setSwitching(opt.id);
      setNotice(null);
      try {
        const res = await fetch(`${creds.url}${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));

        if (res.status === 409 && data.gated) {
          setNotice({ kind: 'warn', text: `Host CLI gated the change (needs a direct DB write). Nano unchanged.` });
        } else if (res.ok && data.changed === false) {
          setNotice({ kind: 'ok', text: `Already on ${opt.label}.` });
        } else if (res.ok && data.ok) {
          setNotice({ kind: 'ok', text: `${noun} set to ${opt.label}. Nano is restarting — back in ~30s.` });
        } else {
          setNotice({ kind: 'err', text: data.error || `Change failed (HTTP ${res.status}).` });
        }
      } catch (e: unknown) {
        setNotice({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
      } finally {
        setSwitching(null);
        // Refresh current state after a beat so the UI reflects the new value.
        setTimeout(() => load(), 1500);
      }
    },
    [load],
  );

  const confirmModel = useCallback(
    (opt: ModelOption, current: string) => {
      if (opt.id === current) return;
      Alert.alert(
        `Switch Nano to ${opt.label}?`,
        'This changes Nano’s model and restarts it. Nano will be offline for ~30 seconds.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: `Switch to ${opt.label}`, style: 'destructive', onPress: () => applyChange('/phone/set-model', { model: opt.id }, opt, 'Model') },
        ],
      );
    },
    [applyChange],
  );

  const confirmEffort = useCallback(
    (opt: ModelOption, current: string) => {
      if (opt.id === current) return;
      Alert.alert(
        `Set effort to ${opt.label}?`,
        'This changes Nano’s reasoning effort and restarts it. Nano will be offline for ~30 seconds.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: `Set ${opt.label}`, style: 'destructive', onPress: () => applyChange('/phone/set-effort', { effort: opt.id }, opt, 'Effort') },
        ],
      );
    },
    [applyChange],
  );

  // System-control actions (kill current turn / reboot service). These take no
  // payload and report via the shared notice banner. They do NOT depend on a
  // successful model read, so the panel stays usable when Nano is wedged.
  const runAction = useCallback(async (endpoint: string, label: string) => {
    const creds = await readCreds();
    if (!creds) {
      setNotice({ kind: 'err', text: 'Relay not configured.' });
      return;
    }
    setActing(endpoint);
    setNotice(null);
    try {
      const res = await fetch(`${creds.url}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 404) {
        setNotice({ kind: 'warn', text: 'Relay is an older build without system-control support. Redeploy the relay.' });
      } else if (res.ok && data.ok) {
        setNotice({ kind: 'ok', text: data.note || `${label} done.` });
      } else {
        setNotice({ kind: 'err', text: data.error || `${label} failed (HTTP ${res.status}).` });
      }
    } catch (e: unknown) {
      setNotice({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setActing(null);
      // Model/effort may have changed state; refresh after a beat.
      setTimeout(() => load(), 2000);
    }
  }, [load]);

  const confirmKill = useCallback(() => {
    Alert.alert(
      'Restart Nano?',
      'Kills Nano’s current turn and respawns it. Use this if Nano is stuck or unresponsive. Any in-progress reply is lost; Nano comes back on the next message (~30s). Other agents are unaffected.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Restart Nano', style: 'destructive', onPress: () => runAction('/phone/kill', 'Nano restart') },
      ],
    );
  }, [runAction]);

  const confirmRestartService = useCallback(() => {
    Alert.alert(
      'Reboot NanoClaw service?',
      'Restarts the whole NanoClaw service on the server — Nano AND every other agent (worker, browser-bots, etc.) bounce together. Use only if a plain “Restart Nano” didn’t clear it. Back in ~30–60s.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Reboot service', style: 'destructive', onPress: () => runAction('/phone/restart-service', 'Service reboot') },
      ],
    );
  }, [runAction]);

  // Shared across the 'data' and 'error' branches so the panic buttons survive
  // a failed model read.
  const systemControl = (
    <>
      <Text style={s.sectionTitle}>SYSTEM CONTROL</Text>
      <View style={s.card}>
        <TouchableOpacity
          activeOpacity={0.6}
          disabled={acting !== null}
          onPress={confirmKill}
          style={s.actionRow}
        >
          <View style={s.actionLeft}>
            <Text style={s.actionIcon}>⟳</Text>
            <View style={s.actionText}>
              <Text style={s.actionLabel}>Restart Nano</Text>
              <Text style={s.actionSub}>Kill the current turn & respawn</Text>
            </View>
          </View>
          {acting === '/phone/kill' ? (
            <ActivityIndicator color="#00d4ff" size="small" />
          ) : (
            <Text style={s.chevron}>›</Text>
          )}
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.6}
          disabled={acting !== null}
          onPress={confirmRestartService}
          style={[s.actionRow, s.optRowBorder]}
        >
          <View style={s.actionLeft}>
            <Text style={[s.actionIcon, s.actionIconDanger]}>⏻</Text>
            <View style={s.actionText}>
              <Text style={[s.actionLabel, s.actionLabelDanger]}>Reboot NanoClaw service</Text>
              <Text style={s.actionSub}>Bounces all agents · last resort</Text>
            </View>
          </View>
          {acting === '/phone/restart-service' ? (
            <ActivityIndicator color="#ff4444" size="small" />
          ) : (
            <Text style={s.chevron}>›</Text>
          )}
        </TouchableOpacity>
      </View>
      <Text style={s.footnote}>
        “Restart Nano” unsticks a frozen turn without touching other agents. “Reboot
        service” is the bigger hammer — only if a restart didn’t help.
      </Text>
    </>
  );

  const noticeBanner = notice && (
    <View
      style={[
        s.notice,
        notice.kind === 'ok' && s.noticeOk,
        notice.kind === 'warn' && s.noticeWarn,
        notice.kind === 'err' && s.noticeErr,
      ]}
    >
      <Text style={s.noticeText}>{notice.text}</Text>
    </View>
  );

  return (
    <SafeAreaView style={s.container}>
      <ScrollView
        style={s.scroll}
        contentContainerStyle={s.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor="#00d4ff" />
        }
      >
        {state.phase === 'loading' && (
          <View style={s.centreState}>
            <ActivityIndicator color="#00d4ff" />
          </View>
        )}

        {state.phase === 'unconfigured' && (
          <View style={s.centreState}>
            <Text style={s.stateTitle}>Relay not configured</Text>
            <Text style={s.stateBody}>
              Open the Browser tab, tap the ⚙ gear icon, and set your relay URL and token.
            </Text>
          </View>
        )}

        {state.phase === 'error' && (
          <>
            {noticeBanner}
            <View style={s.centreState}>
              <Text style={s.errorTitle}>Couldn't load model</Text>
              <Text style={s.errorBody}>{state.message}</Text>
            </View>
            {/* Panic buttons stay reachable even when the model read fails. */}
            {systemControl}
          </>
        )}

        {state.phase === 'data' && (
          <>
            {noticeBanner}

            <Text style={s.sectionTitle}>NANO MODEL</Text>
            <View style={s.card}>
              {state.info.options.map((opt, i) => {
                const isCurrent = opt.id === state.info.current;
                const isBusy = switching === opt.id;
                return (
                  <TouchableOpacity
                    key={opt.id}
                    activeOpacity={isCurrent ? 1 : 0.6}
                    disabled={isCurrent || switching !== null}
                    onPress={() => confirmModel(opt, state.info.current)}
                    style={[s.optRow, i > 0 && s.optRowBorder]}
                  >
                    <View style={s.optLeft}>
                      <View style={[s.radio, isCurrent && s.radioOn]}>
                        {isCurrent && <View style={s.radioDot} />}
                      </View>
                      <Text style={[s.optLabel, isCurrent && s.optLabelCurrent]}>{opt.label}</Text>
                    </View>
                    {isBusy ? (
                      <ActivityIndicator color="#00d4ff" size="small" />
                    ) : isCurrent ? (
                      <Text style={s.currentTag}>CURRENT</Text>
                    ) : (
                      <Text style={s.chevron}>›</Text>
                    )}
                  </TouchableOpacity>
                );
              })}
            </View>

            <Text style={s.footnote}>
              Switching restarts Nano (~30s offline). Model changes apply immediately on the
              next turn. Pull down to refresh.
            </Text>

            {state.info.effortOptions && state.info.effortOptions.length > 0 && (
              <>
                <Text style={s.sectionTitle}>EFFORT · OPUS 5</Text>
                <View style={s.card}>
                  {state.info.effortOptions.map((opt, i) => {
                    const isCurrent = opt.id === (state.info.effort ?? '');
                    const isBusy = switching === opt.id;
                    return (
                      <TouchableOpacity
                        key={opt.id || 'default'}
                        activeOpacity={isCurrent ? 1 : 0.6}
                        disabled={isCurrent || switching !== null}
                        onPress={() => confirmEffort(opt, state.info.effort ?? '')}
                        style={[s.optRow, i > 0 && s.optRowBorder]}
                      >
                        <View style={s.optLeft}>
                          <View style={[s.radio, isCurrent && s.radioOn]}>
                            {isCurrent && <View style={s.radioDot} />}
                          </View>
                          <Text style={[s.optLabel, isCurrent && s.optLabelCurrent]}>{opt.label}</Text>
                        </View>
                        {isBusy ? (
                          <ActivityIndicator color="#00d4ff" size="small" />
                        ) : isCurrent ? (
                          <Text style={s.currentTag}>CURRENT</Text>
                        ) : (
                          <Text style={s.chevron}>›</Text>
                        )}
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <Text style={s.footnote}>
                  Effort trades speed and cost against depth. It only applies when Nano is on
                  Opus 5 — other models ignore it. “Default” uses Anthropic’s baseline.
                </Text>
              </>
            )}

            {systemControl}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

// ─── Styles ─────────────────────────────────────────────────────────────────

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0a0a0a' },
  scroll: { flex: 1 },
  scrollContent: { paddingBottom: 40 },

  centreState: { paddingTop: 80, paddingHorizontal: 36, alignItems: 'center' },
  stateTitle: { color: '#ccc', fontSize: 17, fontWeight: '600', marginBottom: 10, textAlign: 'center' },
  stateBody: { color: '#555', fontSize: 14, textAlign: 'center', lineHeight: 21 },
  errorTitle: { color: '#ff4444', fontSize: 16, fontWeight: '600', marginBottom: 8, textAlign: 'center' },
  errorBody: { color: '#666', fontSize: 13, textAlign: 'center' },

  notice: {
    marginHorizontal: 12,
    marginTop: 16,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
  },
  noticeOk: { backgroundColor: 'rgba(92,226,142,0.10)', borderColor: 'rgba(92,226,142,0.35)' },
  noticeWarn: { backgroundColor: 'rgba(240,177,66,0.10)', borderColor: 'rgba(240,177,66,0.35)' },
  noticeErr: { backgroundColor: 'rgba(255,68,68,0.10)', borderColor: 'rgba(255,68,68,0.35)' },
  noticeText: { color: '#ddd', fontSize: 13, lineHeight: 19 },

  sectionTitle: {
    color: '#444',
    fontSize: 11,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 1,
    paddingHorizontal: 16,
    paddingTop: 24,
    paddingBottom: 6,
  },

  card: {
    backgroundColor: '#111',
    borderRadius: 12,
    marginHorizontal: 12,
    borderWidth: 1,
    borderColor: '#1e1e1e',
    overflow: 'hidden',
  },

  optRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 16,
  },
  optRowBorder: { borderTopWidth: 1, borderTopColor: '#1a1a1a' },
  optLeft: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  radio: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#333',
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOn: { borderColor: '#00d4ff' },
  radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: '#00d4ff' },
  optLabel: { color: '#aaa', fontSize: 16 },
  optLabelCurrent: { color: '#fff', fontWeight: '600' },
  currentTag: { color: '#00d4ff', fontSize: 11, fontWeight: '700', letterSpacing: 0.5 },
  chevron: { color: '#444', fontSize: 22, fontWeight: '300' },

  // System-control action rows
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 15,
  },
  actionLeft: { flexDirection: 'row', alignItems: 'center', gap: 12, flexShrink: 1 },
  actionText: { flexShrink: 1 },
  actionIcon: { color: '#00d4ff', fontSize: 20, width: 22, textAlign: 'center' },
  actionIconDanger: { color: '#ff4444' },
  actionLabel: { color: '#eee', fontSize: 16, fontWeight: '600' },
  actionLabelDanger: { color: '#ff6b6b' },
  actionSub: { color: '#555', fontSize: 12, marginTop: 2 },

  footnote: {
    color: '#444',
    fontSize: 12,
    lineHeight: 18,
    paddingHorizontal: 18,
    paddingTop: 18,
  },
});
