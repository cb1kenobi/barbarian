import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { normalizeWeapon, weaponAssetPath, weaponFaviconPath, weaponOptions, type Weapon } from './weapons';
import { useCloseOnEscape } from './escape-layers';

export type Theme = 'light' | 'dark' | 'slayer';
export type FontSize = 'small' | 'normal';
export type AgentEffort = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export interface AppearanceConfig { theme: Theme; fontSize: FontSize; weapon: Weapon }
interface AgentSelectionSettings { provider: string; model: string; effort: AgentEffort }
interface CodeReviewAgentSettings extends AgentSelectionSettings { id: string; priority: number }
export interface RepositoryConfig {
  name: string;
  priority: number;
  watchIssues: boolean;
  watchPullRequests: boolean;
  path: string;
  reviewSkill: string;
  feedbackSkill: string;
  labels: Record<string, number>;
}
export interface SettingsConfig {
  server: { bindAddress: '127.0.0.1' | '0.0.0.0'; port: number; trustedHosts: string[] };
  desktop: { launchAtLogin: boolean; globalShortcut: string };
  profile: { name: string; reviewName: string; timezone: string; githubLogin: string };
  appearance: AppearanceConfig;
  monitor: { intervalMinutes: number; runOnStartup: boolean };
  repositories: RepositoryConfig[];
  review: { requestedReviewer: string; fallbackTeams: string[]; autoCleanup: boolean; saveAsDraft: boolean };
  agents: {
    codeReview: CodeReviewAgentSettings[];
    chat: AgentSelectionSettings;
    reviewRoomNetworkAccess: boolean;
    reviewRouting: 'random' | 'round_robin' | 'priority';
    usageHeadroomPercent: number;
    autoReview: boolean;
    autoAddressFeedback: boolean;
    maxConcurrent: number;
    maxAutomaticAttempts: number;
    retryBaseMinutes: number;
    maxRunsPerPullRequestPerHour: number;
  };
  statusUpdate: { enabled: boolean; workdays: string[]; daysOff: string[] };
}
interface AdvancedSettings {
  server: {
    active: SettingsConfig['server'];
    restartRequired: boolean;
  };
  workspaceRoot: string;
  linear: { enabled: boolean; configured: boolean };
  providers: Array<{
    name: string;
    supportsModel: boolean;
    supportsEffort: boolean;
    supportsModelDiscovery: boolean;
    models: Array<{ id: string; name: string; isDefault: boolean }>;
    defaultModel: string | null;
    error?: string;
  }>;
}

interface EditableRepository extends Omit<RepositoryConfig, 'labels'> { id: string; labelsText: string }
interface SettingsDraft extends Omit<SettingsConfig, 'repositories'> {
  repositories: EditableRepository[];
}

const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const effortLevels: AgentEffort[] = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
let localId = 0;
const nextId = () => `settings-${localId += 1}`;

export function applyAppearance(appearance: AppearanceConfig): void {
  const weapon = normalizeWeapon(appearance.weapon);
  document.documentElement.dataset.theme = appearance.theme;
  document.documentElement.dataset.fontSize = appearance.fontSize;
  document.documentElement.dataset.weapon = weapon;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', appearance.theme === 'light' ? '#f4f5f0' : '#11120f');
  document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.setAttribute('href', weaponFaviconPath(weapon));
  try { localStorage.setItem('barbarian.appearance', JSON.stringify({ ...appearance, weapon })); } catch {}
}

export function timezoneOptions(current?: string): string[] {
  const supportedValuesOf = (Intl as typeof Intl & {
    supportedValuesOf?: (key: 'timeZone') => string[];
  }).supportedValuesOf;
  const values = supportedValuesOf ? supportedValuesOf('timeZone') : ['UTC'];
  return current && !values.includes(current) ? [current, ...values] : values;
}

export function formatLabels(labels: Record<string, number>): string {
  return Object.entries(labels).map(([name, weight]) => `${name}: ${weight}`).join('\n');
}

export function parseLabels(value: string): Record<string, number> {
  const labels: Record<string, number> = {};
  for (const [index, source] of value.split('\n').entries()) {
    const line = source.trim();
    if (!line) continue;
    const match = line.match(/^(.+?):\s*(-?\d+)$/);
    if (!match) throw new Error(`Label weight line ${index + 1} must look like “security: 80”`);
    labels[match[1]!.trim()] = Number(match[2]);
  }
  return labels;
}

export function splitItems(value: string): string[] {
  return value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

export function compareAlphabetically(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: 'base' }) || left.localeCompare(right);
}

function toDraft(config: SettingsConfig): SettingsDraft {
  return {
    ...structuredClone(config),
    repositories: config.repositories.map((repository) => ({
      ...repository, id: nextId(), labelsText: formatLabels(repository.labels),
    })),
  };
}

function fromDraft(draft: SettingsDraft): SettingsConfig {
  return {
    ...structuredClone(draft),
    repositories: draft.repositories.map(({ id: _id, labelsText, ...repository }) => ({
      ...repository,
      name: repository.name.trim(),
      path: repository.path.trim(),
      reviewSkill: repository.reviewSkill.trim(),
      feedbackSkill: repository.feedbackSkill.trim(),
      labels: parseLabels(labelsText),
    })),
  } as SettingsConfig;
}

function messageFromResponse(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return fallback;
  const candidate = body as { error?: string; issues?: Array<{ path?: string; message?: string }> };
  const issue = candidate.issues?.[0];
  return issue ? `${issue.path || 'config'}: ${issue.message || 'invalid value'}` : candidate.error || fallback;
}

function NumberInput({ value, onChange, ...constraints }: {
  value: number;
  onChange: (value: number) => void;
  min?: string;
  max?: string;
  required?: boolean;
}) {
  const [empty, setEmpty] = useState(false);
  return <input
    type="number"
    {...constraints}
    value={empty ? '' : value}
    onChange={(event) => {
      const { value: raw, min } = event.currentTarget;
      setEmpty(raw === '');
      onChange(raw === '' ? Math.max(0, Number(min)) : Number(raw));
    }}
    onBlur={() => setEmpty(false)}
  />;
}

function AgentPicker({
  selection, providers, modelsLoading, onChange,
}: {
  selection: AgentSelectionSettings;
  providers: AdvancedSettings['providers'];
  modelsLoading: boolean;
  onChange: (selection: AgentSelectionSettings) => void;
}) {
  const sortedProviders = [...providers].sort((left, right) => compareAlphabetically(left.name, right.name));
  const provider = sortedProviders.find((candidate) => candidate.name === selection.provider);
  const detectedModels = provider?.models || [];
  const sortedDetectedModels = [...detectedModels].sort((left, right) => compareAlphabetically(left.name, right.name));
  const modelDiscoveryLoading = Boolean(modelsLoading && provider?.supportsModelDiscovery && detectedModels.length === 0);
  const selectedModelIsDetected = !selection.model || detectedModels.some((model) => model.id === selection.model);
  const defaultName = detectedModels.find((model) => model.id === provider?.defaultModel)?.name || provider?.defaultModel;
  return <div className="settings-grid three agent-picker">
    <label><span>Provider</span><select required value={selection.provider} onChange={(event) => onChange({ provider: event.target.value, model: '', effort: '' })}>
      {!providers.some((candidate) => candidate.name === selection.provider) && <option value={selection.provider}>{selection.provider}</option>}
      {sortedProviders.map((candidate) => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
    </select></label>
    <label><span>Model <small>{detectedModels.length ? `${detectedModels.length} detected` : modelDiscoveryLoading ? 'loading' : provider?.error ? 'discovery failed' : provider?.supportsModel ? defaultName ? `CLI default: ${defaultName}` : 'blank uses CLI default' : 'not supported'}</small></span>{modelDiscoveryLoading
      ? <div className="model-discovery-loading" role="status"><span aria-hidden="true" />Detecting models…</div>
      : detectedModels.length ? <select value={selection.model} onChange={(event) => onChange({ ...selection, model: event.target.value })}>
        <option value="">{defaultName ? `CLI default — ${defaultName}` : 'CLI default'}</option>
        {!selectedModelIsDetected && <option value={selection.model}>{selection.model}</option>}
        {sortedDetectedModels.map((model) => <option key={model.id} value={model.id}>{model.name}{model.isDefault ? ' — default' : ''}</option>)}
      </select>
      : <input disabled={!provider?.supportsModel} placeholder="CLI default" value={selection.model} onChange={(event) => onChange({ ...selection, model: event.target.value })} />}</label>
    <label><span>Effort <small>{provider?.supportsEffort ? 'reasoning depth' : 'not supported'}</small></span><select className={!provider?.supportsEffort ? 'unsupported-field' : undefined} disabled={!provider?.supportsEffort} value={provider?.supportsEffort ? selection.effort : ''} onChange={(event) => onChange({ ...selection, effort: event.target.value as AgentEffort })}>{effortLevels.map((effort) => <option key={effort || 'default'} value={effort}>{effort || 'CLI default'}</option>)}</select></label>
  </div>;
}

function CodeReviewAgentRow({
  providers, selection, modelsLoading, onChange, onRemove,
}: {
  providers: AdvancedSettings['providers'];
  selection: CodeReviewAgentSettings;
  modelsLoading: boolean;
  onChange: (selection: CodeReviewAgentSettings) => void;
  onRemove: () => void;
}) {
  return <article className="settings-card code-review-agent-row enabled">
    <button type="button" className="remove-button" onClick={onRemove} aria-label={`Remove ${selection.provider} review agent`}>×</button>
    <AgentPicker
      selection={selection}
      providers={providers}
      modelsLoading={modelsLoading}
      onChange={(next) => onChange({ ...selection, ...next })}
    />
    <label className="review-agent-priority"><span>Priority <small>higher runs first</small></span><NumberInput min="-1000" max="1000" value={selection.priority} onChange={(value) => onChange({ ...selection, priority: value })} /></label>
  </article>;
}

export function SettingsModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [configFile, setConfigFile] = useState('config/barbarian.yaml');
  const [revision, setRevision] = useState('');
  const [warning, setWarning] = useState('');
  const [advanced, setAdvanced] = useState<AdvancedSettings | null>(null);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const originalAppearance = useRef<AppearanceConfig | null>(null);
  const saved = useRef(false);
  const savingRef = useRef(false);
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void fetch('/api/settings', { signal: controller.signal }).then(async (response) => {
      const body = await response.json() as { config?: SettingsConfig; advanced?: AdvancedSettings; configFile?: string; revision?: string; warning?: string | null };
      if (!response.ok || !body.config) throw new Error(messageFromResponse(body, response.statusText));
      originalAppearance.current = body.config.appearance;
      setConfigFile(body.configFile || 'config/barbarian.yaml');
      setRevision(body.revision || '');
      setWarning(body.warning || '');
      setAdvanced(body.advanced || null);
      setDraft(toDraft(body.config));
      setModelsLoading(true);
      void fetch('/api/settings/agent-models', { signal: controller.signal }).then(async (modelsResponse) => {
        const modelsBody = await modelsResponse.json() as {
          providers?: Array<Pick<AdvancedSettings['providers'][number], 'name' | 'models' | 'defaultModel' | 'error'>>;
        };
        if (!modelsResponse.ok) throw new Error(modelsResponse.statusText);
        setAdvanced((current) => current ? {
          ...current,
          providers: current.providers.map((provider) => ({
            ...provider,
            ...modelsBody.providers?.find((candidate) => candidate.name === provider.name),
          })),
        } : current);
      }).catch(() => undefined).finally(() => { if (active) setModelsLoading(false); });
    }).catch((caught) => {
      if ((caught as Error).name !== 'AbortError') setError(caught instanceof Error ? caught.message : String(caught));
    });
    return () => { active = false; controller.abort(); };
  }, []);

  useEffect(() => {
    if (draft) applyAppearance(draft.appearance);
  }, [draft?.appearance]);

  useCloseOnEscape(() => { if (!savingRef.current) onCloseRef.current(); });

  useEffect(() => {
    closeButton.current?.focus();
    return () => {
      if (!saved.current && originalAppearance.current) applyAppearance(originalAppearance.current);
    };
  }, []);

  const timezoneOptionNodes = useMemo(
    () => timezoneOptions(draft?.profile.timezone).map((timezone) => <option key={timezone}>{timezone}</option>),
    [draft?.profile.timezone],
  );
  const updateRepository = (index: number, patch: Partial<EditableRepository>) => setDraft((current) => current && ({
    ...current,
    repositories: current.repositories.map((repository, candidate) => candidate === index ? { ...repository, ...patch } : repository),
  }));
  const removeRepository = (index: number) => setDraft((current) => current && ({
    ...current, repositories: current.repositories.filter((_, candidate) => candidate !== index),
  }));
  const addRepository = () => setDraft((current) => current && ({
    ...current,
    repositories: [...current.repositories, {
      id: nextId(), name: '', priority: 0, watchIssues: true, watchPullRequests: true,
      path: '', reviewSkill: 'cb1-code-review', feedbackSkill: '', labelsText: '',
    }],
  }));
  const updateReviewAgent = (index: number, selection: CodeReviewAgentSettings) => setDraft((current) => current && ({
    ...current,
    agents: {
      ...current.agents,
      codeReview: current.agents.codeReview.map((agent, candidate) => candidate === index ? selection : agent),
    },
  }));
  const removeReviewAgent = (index: number) => setDraft((current) => current && ({
    ...current,
    agents: { ...current.agents, codeReview: current.agents.codeReview.filter((_, candidate) => candidate !== index) },
  }));
  const addReviewAgent = () => setDraft((current) => current && ({
    ...current,
    agents: {
      ...current.agents,
      codeReview: [...current.agents.codeReview, {
        id: `review-${crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`,
        provider: advanced?.providers[0]?.name || '', model: '', effort: '', priority: 0,
      }],
    },
  }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const config = fromDraft(draft);
      const response = await fetch('/api/settings', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, config }),
      });
      const body = await response.json().catch(() => ({})) as {
        revision?: string;
        advanced?: AdvancedSettings;
      };
      if (!response.ok) throw new Error(messageFromResponse(body, response.statusText));
      saved.current = true;
      await onSaved();
      await window.barbarianDesktop?.applyPreferences();
      if (body.advanced?.server.restartRequired) {
        setRevision(body.revision || revision);
        setAdvanced(body.advanced);
        setRestartRequired(true);
        if (window.barbarianDesktop) {
          await window.barbarianDesktop.restartServer();
          return;
        }
        return;
      }
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return <div className="modal-backdrop settings-backdrop" onMouseDown={() => { if (!saving) onClose(); }}>
    <section className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onMouseDown={(event) => event.stopPropagation()}>
      <button ref={closeButton} type="button" className="drawer-close" onClick={onClose} disabled={saving} aria-label="Close settings">×</button>
      <header className="settings-header"><div><span className="section-label">CONFIGURATION</span><h2 id="settings-title">Settings</h2><p>Changes are saved to <code>{configFile}</code>. Secrets in <code>.env</code> are never shown here.</p>{warning && <p className="settings-warning">{warning}</p>}</div></header>
      {!draft ? <div className="settings-loading">{error || 'Loading configuration…'}</div> : <form onSubmit={(event) => void submit(event)}>
        <div className="settings-body">
          <fieldset className="settings-section"><legend>Profile</legend><div className="settings-description-list">
            <div className="settings-description-row">
              <label><span>Your Name</span><input required aria-describedby="profile-name-description" value={draft.profile.name} onChange={(event) => setDraft({ ...draft, profile: { ...draft.profile, name: event.target.value } })} /></label>
              <p id="profile-name-description">Display name used in the dashboard greeting and other personalized text.</p>
            </div>
            <div className="settings-description-row">
              <label><span>GitHub login</span><input aria-describedby="profile-github-description" value={draft.profile.githubLogin} onChange={(event) => setDraft({ ...draft, profile: { ...draft.profile, githubLogin: event.target.value } })} /></label>
              <p id="profile-github-description">Identifies your assigned issues, reviews, approvals, and authored PRs. Leave blank to use the account authenticated by <code>gh</code>.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Timezone</span><select aria-describedby="profile-timezone-description" value={draft.profile.timezone} onChange={(event) => setDraft({ ...draft, profile: { ...draft.profile, timezone: event.target.value } })}>{timezoneOptionNodes}</select></label>
              <p id="profile-timezone-description">Controls displayed timestamps, workday boundaries, and status-update dates.</p>
            </div>
          </div></fieldset>

          <fieldset className="settings-section"><legend>Appearance</legend><div className="choice-groups">
            <div><span className="field-label">Theme</span><div className="choice-row">{(['light', 'dark', 'slayer'] as Theme[]).map((theme) => <label className={`choice-card theme-${theme}`} key={theme}><input type="radio" name="theme" checked={draft.appearance.theme === theme} onChange={() => setDraft({ ...draft, appearance: { ...draft.appearance, theme } })} /><span>{theme[0]!.toUpperCase() + theme.slice(1)}</span></label>)}</div></div>
            <div><span className="field-label">Font size</span><div className="choice-row">{(['small', 'normal'] as FontSize[]).map((fontSize) => <label className="choice-card" key={fontSize}><input type="radio" name="font-size" checked={draft.appearance.fontSize === fontSize} onChange={() => setDraft({ ...draft, appearance: { ...draft.appearance, fontSize } })} /><span>{fontSize[0]!.toUpperCase() + fontSize.slice(1)}</span></label>)}</div></div>
            <div className="weapon-choice-group"><span className="field-label">Weapon</span><div className="weapon-choice-row">{weaponOptions.map((weapon) => <label className="choice-card weapon-choice" key={weapon.id} title={weapon.label}><input type="radio" name="weapon" checked={draft.appearance.weapon === weapon.id} onChange={() => setDraft({ ...draft, appearance: { ...draft.appearance, weapon: weapon.id } })} /><i className="weapon-option-mark" aria-hidden="true" style={{ '--weapon-option': `url("${weaponAssetPath(weapon.id)}")` } as CSSProperties} /><span>{weapon.label}</span></label>)}</div></div>
          </div></fieldset>

          <fieldset className="settings-section"><legend>Server</legend><div className="settings-description-list">
            <div className="settings-description-row">
              <label><span>Listen on</span><select value={draft.server.bindAddress} onChange={(event) => setDraft({ ...draft, server: { ...draft.server, bindAddress: event.target.value as SettingsConfig['server']['bindAddress'] } })}>
                <option value="127.0.0.1">This Mac only — 127.0.0.1</option>
                <option value="0.0.0.0">All network interfaces — 0.0.0.0</option>
              </select></label>
              <p>{draft.server.bindAddress === '0.0.0.0'
                ? 'Remote access is enabled on every IPv4 interface. Restrict access with your VPN and macOS firewall; Barbarian does not authenticate requests.'
                : 'Only applications running on this Mac can connect.'}</p>
            </div>
            <div className="settings-description-row">
              <label><span>Port</span><NumberInput min="1024" max="65535" required value={draft.server.port} onChange={(value) => setDraft({ ...draft, server: { ...draft.server, port: value } })} /></label>
              <p>Changing the address or port takes effect after the server restarts.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Trusted remote hosts</span><input placeholder="barbarian.example.vpn, 100.64.0.10" value={draft.server.trustedHosts.join(', ')} onChange={(event) => setDraft({ ...draft, server: { ...draft.server, trustedHosts: splitItems(event.target.value) } })} /></label>
              <p>Required when listening on all interfaces. Enter only the VPN hostnames or IP addresses people will use to open Barbarian.</p>
            </div>
          </div></fieldset>

          <fieldset className="settings-section"><legend>Desktop app</legend><div className="settings-description-list">
            <div className="settings-description-row">
              <label className="check-field"><input type="checkbox" checked={draft.desktop.launchAtLogin} onChange={(event) => setDraft({ ...draft, desktop: { ...draft.desktop, launchAtLogin: event.target.checked } })} /><span>Launch Barbarian when I log in</span></label>
              <p>Starts the desktop shell and server in the background after you sign in to this Mac.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Focus shortcut</span><input placeholder="CommandOrControl+Shift+Space" value={draft.desktop.globalShortcut} onChange={(event) => setDraft({ ...draft, desktop: { ...draft.desktop, globalShortcut: event.target.value } })} /></label>
              <p>Global Electron accelerator used to show and focus Barbarian. Leave blank to disable it.</p>
            </div>
          </div></fieldset>

          <fieldset className="settings-section"><legend>Monitoring</legend><div className="settings-grid two">
            <label><span>Interval (minutes)</span><NumberInput min="20" required value={draft.monitor.intervalMinutes} onChange={(value) => setDraft({ ...draft, monitor: { ...draft.monitor, intervalMinutes: value } })} /></label>
            <label className="check-field"><input type="checkbox" checked={draft.monitor.runOnStartup} onChange={(event) => setDraft({ ...draft, monitor: { ...draft.monitor, runOnStartup: event.target.checked } })} /><span>Sync when server starts</span></label>
          </div></fieldset>

          <fieldset className="settings-section repositories-section"><legend>Repositories</legend>
            <div className="settings-list">{draft.repositories.map((repository, index) => <article className="settings-card" key={repository.id}>
              <div className="settings-card-head"><strong>Repository {index + 1}</strong><button type="button" className="danger-text" onClick={() => removeRepository(index)}>Remove</button></div>
              <div className="settings-grid repo-fields">
                <div className="repo-main-fields">
                  <label><span>GitHub Repository (owner/name)</span><input required placeholder="owner/name" value={repository.name} onChange={(event) => updateRepository(index, { name: event.target.value })} /></label>
                  <label><span>Local repository path</span><input placeholder="/absolute/path/to/repository" value={repository.path} onChange={(event) => updateRepository(index, { path: event.target.value })} /></label>
                  <div className="repo-secondary-fields">
                    <label className="repo-priority"><span>Priority</span><NumberInput value={repository.priority} onChange={(value) => updateRepository(index, { priority: value })} /></label>
                    <label><span>Review skill</span><input required value={repository.reviewSkill} onChange={(event) => updateRepository(index, { reviewSkill: event.target.value })} /></label>
                    <label><span>Feedback skill</span><input placeholder="harper-engineering-guidelines" value={repository.feedbackSkill} onChange={(event) => updateRepository(index, { feedbackSkill: event.target.value })} /></label>
                    <div className="repo-watch-fields">
                      <label className="check-field"><input type="checkbox" checked={repository.watchIssues} onChange={(event) => updateRepository(index, { watchIssues: event.target.checked })} /><span>Watch issues</span></label>
                      <label className="check-field"><input type="checkbox" checked={repository.watchPullRequests} onChange={(event) => updateRepository(index, { watchPullRequests: event.target.checked })} /><span>Watch pull requests</span></label>
                    </div>
                  </div>
                </div>
                <label className="repo-label-weights"><span>Label weights <small>one “label: weight” per line</small></span><textarea rows={4} placeholder={'security: 80\nregression: 60'} value={repository.labelsText} onChange={(event) => updateRepository(index, { labelsText: event.target.value })} /></label>
              </div>
            </article>)}</div>
            <button type="button" className="add-button" onClick={addRepository}>＋ Add repository</button>
          </fieldset>

          <fieldset className="settings-section"><legend>Review behavior</legend><div className="settings-description-list">
            <div className="settings-description-row">
              <label className="check-field"><input type="checkbox" aria-describedby="review-draft-description" checked={draft.review.saveAsDraft} onChange={(event) => setDraft({ ...draft, review: { ...draft.review, saveAsDraft: event.target.checked } })} /><span>Save review comments as pending</span></label>
              <p id="review-draft-description">When enabled, batch issues into a pending GitHub review for you to submit. When disabled, publish new issues to the PR. Existing pending reviews always require your submission.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Reviewer Name</span><input aria-describedby="reviewer-name-description" placeholder="Optional" value={draft.profile.reviewName} onChange={(event) => setDraft({ ...draft, profile: { ...draft.profile, reviewName: event.target.value } })} /></label>
              <p id="reviewer-name-description">Optional attribution on GitHub review comments. Leave blank to use “Reviewed” without a name.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Requested reviewer</span><input aria-describedby="requested-reviewer-description" value={draft.review.requestedReviewer} onChange={(event) => setDraft({ ...draft, review: { ...draft.review, requestedReviewer: event.target.value } })} /></label>
              <p id="requested-reviewer-description">GitHub login Barbarian treats as the target reviewer. Leave blank to use your profile login.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Fallback teams <small>comma-separated</small></span><input aria-describedby="fallback-teams-description" value={draft.review.fallbackTeams.join(', ')} onChange={(event) => setDraft({ ...draft, review: { ...draft.review, fallbackTeams: splitItems(event.target.value) } })} /></label>
              <p id="fallback-teams-description">Team review requests that enter your queue when no individual reviewer is requested.</p>
            </div>
            <div className="settings-description-row">
              <label><span>Workspace root <small>edit in YAML</small></span><code className="readonly-value">{advanced?.workspaceRoot || 'Not configured'}</code></label>
              <p>Dedicated directory for cached clones and per-PR worktrees created by Prepare locally.</p>
            </div>
            <div className="settings-description-row">
              <label className="check-field"><input type="checkbox" aria-describedby="workspace-cleanup-description" checked={draft.review.autoCleanup} onChange={(event) => setDraft({ ...draft, review: { ...draft.review, autoCleanup: event.target.checked } })} /><span>Clean completed workspaces</span></label>
              <p id="workspace-cleanup-description">Remove prepared PR worktrees after their pull requests are merged or closed.</p>
            </div>
          </div></fieldset>

          <fieldset className="settings-section"><legend>Code Review Agents</legend>
            <p className="settings-section-description">One available agent handles each review. Add the same provider more than once to use different models, efforts, or account-backed provider instances.</p>
            <div className="settings-list code-review-agents">{draft.agents.codeReview.map((selection, index) => <CodeReviewAgentRow
              key={selection.id}
              providers={advanced?.providers || []}
              selection={selection}
              modelsLoading={modelsLoading}
              onChange={(next) => updateReviewAgent(index, next)}
              onRemove={() => removeReviewAgent(index)}
            />)}</div>
            {!draft.agents.codeReview.length && <p className="settings-empty">No code review agents configured.</p>}
            <button type="button" className="add-button" disabled={!advanced?.providers.length} onClick={addReviewAgent}>＋ Add provider</button>
          </fieldset>

          <fieldset className="settings-section"><legend>Chat Agent</legend>
            <p className="settings-section-description">Used for conversations about pull requests, issues, and local branches.</p>
            <AgentPicker selection={draft.agents.chat} providers={advanced?.providers || []} modelsLoading={modelsLoading} onChange={(chat) => setDraft({ ...draft, agents: { ...draft.agents, chat } })} />
            <label className="check-field"><input type="checkbox" checked={draft.agents.reviewRoomNetworkAccess} onChange={(event) => setDraft({ ...draft, agents: { ...draft.agents, reviewRoomNetworkAccess: event.target.checked } })} /><span>Allow network access in Review Room</span></label>
            <p className="settings-section-description">Lets dashboard and PR-linked editor conversations access the network using your GitHub authentication to investigate CI checks and logs. Codex keeps file access read-only unless editing is enabled. Turning this off restores provider defaults and stops inheriting GitHub tokens.</p>
          </fieldset>

          <fieldset className="settings-section"><legend>Agent behavior</legend><div className="settings-grid four">
            <label><span>Review routing</span><select value={draft.agents.reviewRouting} onChange={(event) => setDraft({ ...draft, agents: { ...draft.agents, reviewRouting: event.target.value as SettingsConfig['agents']['reviewRouting'] } })}><option value="random">Random</option><option value="round_robin">Round robin</option><option value="priority">Priority-based</option></select></label>
            <label><span>Usage headroom <small>percent reserved</small></span><NumberInput min="0" max="100" value={draft.agents.usageHeadroomPercent} onChange={(value) => setDraft({ ...draft, agents: { ...draft.agents, usageHeadroomPercent: value } })} /></label>
            <label><span>Max concurrent</span><NumberInput min="1" max="8" value={draft.agents.maxConcurrent} onChange={(value) => setDraft({ ...draft, agents: { ...draft.agents, maxConcurrent: value } })} /></label>
            <label><span>Max attempts</span><NumberInput min="1" max="10" value={draft.agents.maxAutomaticAttempts} onChange={(value) => setDraft({ ...draft, agents: { ...draft.agents, maxAutomaticAttempts: value } })} /></label>
            <label><span>Runs / PR / hour</span><NumberInput min="1" max="20" value={draft.agents.maxRunsPerPullRequestPerHour} onChange={(value) => setDraft({ ...draft, agents: { ...draft.agents, maxRunsPerPullRequestPerHour: value } })} /></label>
            <label><span>Feedback retry base <small>minutes</small></span><NumberInput min="1" max="120" value={draft.agents.retryBaseMinutes} onChange={(value) => setDraft({ ...draft, agents: { ...draft.agents, retryBaseMinutes: value } })} /></label>
            <label className="check-field"><input type="checkbox" checked={draft.agents.autoReview} onChange={(event) => setDraft({ ...draft, agents: { ...draft.agents, autoReview: event.target.checked } })} /><span>Automatically review</span></label>
            <label className="check-field"><input type="checkbox" checked={draft.agents.autoAddressFeedback} onChange={(event) => setDraft({ ...draft, agents: { ...draft.agents, autoAddressFeedback: event.target.checked } })} /><span>Automatically address feedback on my PRs</span></label>
          </div></fieldset>

          <fieldset className="settings-section"><legend>Status updates &amp; Linear</legend><div className="settings-grid two">
            <div><label className="check-field"><input type="checkbox" checked={draft.statusUpdate.enabled} onChange={(event) => setDraft({ ...draft, statusUpdate: { ...draft.statusUpdate, enabled: event.target.checked } })} /><span>Prepare daily status updates</span></label><span className="field-label spaced">Workdays</span><div className="weekday-row">{weekdays.map((day) => <label key={day}><input type="checkbox" checked={draft.statusUpdate.workdays.includes(day)} onChange={(event) => setDraft({ ...draft, statusUpdate: { ...draft.statusUpdate, workdays: event.target.checked ? [...draft.statusUpdate.workdays, day] : draft.statusUpdate.workdays.filter((candidate) => candidate !== day) } })} /><span>{day.slice(0, 3)}</span></label>)}</div><label><span>Days off <small>dates separated by commas or lines</small></span><textarea rows={2} value={draft.statusUpdate.daysOff.join('\n')} onChange={(event) => setDraft({ ...draft, statusUpdate: { ...draft.statusUpdate, daysOff: splitItems(event.target.value) } })} /></label></div>
            <div><span className="field-label">Linear integration <small>edit in YAML</small></span><code className="readonly-value command-value">{advanced?.linear.enabled ? advanced.linear.configured ? 'Enabled and configured' : 'Enabled without a command' : 'Disabled'}</code></div>
          </div></fieldset>
        </div>
        <footer className="settings-footer">{error && <p className="settings-error">{error}</p>}{restartRequired && <p className="settings-warning">Settings saved. Restart the standalone server to use {draft.server.bindAddress}:{draft.server.port}.</p>}<span /><button type="button" className="muted-button" onClick={onClose} disabled={saving}>{restartRequired ? 'Close' : 'Cancel'}</button><button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button></footer>
      </form>}
    </section>
  </div>;
}
