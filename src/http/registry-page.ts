/**
 * Registry status page — live view of discovered providers/regions/models.
 * Rendered with the shared Tailwind/Alpine shell. Read-only over the live
 * catalog; contains no hardcoded model data.
 */
import type { ProxyConfig } from "../config.ts";
import { currentServingKey } from "../logging/serving-alert.ts";
import { formatCanonicalId } from "../model/canonical-id.ts";
import type { Catalog, DiscoveredModel, SourceStatus } from "../model/catalog.ts";
import { virtualTierStatuses } from "../router.ts";
import { jsonForScript, renderShell } from "./shell.ts";

export interface RegistrySnapshot {
  providers: string[];
  primaryRegion: string;
  profilePreference: string;
  regions: { key: string; awsRegion: string }[];
  /** Per-source discovery outcomes (bedrock regions + external providers). */
  sources: readonly SourceStatus[];
  /**
   * Load-time warnings (unset env vars resolved empty). /status.json is
   * admin-key gated — only var NAMES here, never values (and never the inbound
   * key: just the `inboundAuthEphemeral` boolean).
   */
  warnings?: readonly string[];
  /** True when inbound auth runs on a process-minted ephemeral key. */
  inboundAuthEphemeral?: true;
  /**
   * Virtual tier resolutions (ids only — admin-authenticated page; VIRTUAL_MODELS.md):
   * tier name → the canonical id it currently resolves to (null = none).
   */
  virtualTiers?: {
    name: string;
    resolution: string | null;
    available: number;
    candidates: number;
  }[];
  /** Credential-pool LABELS per provider (admin page: labels, never values). */
  pools?: { provider: string; labels: string[] }[];
  /**
   * The account (provider/label) that served the last successful inference —
   * null until the first request or when servingChangePing is off. Labels
   * only. Consumed by `bun run cli ping` (host-side change watcher).
   */
  servingAccount: string | null;
  counts: {
    total: number;
    byBackend: Record<string, number>;
    byRegion: Record<string, number>;
    anthropic: number;
    nonAnthropic: number;
  };
  models: {
    canonicalId: string;
    provider: string;
    backend: string;
    regionKey: string;
    awsRegion: string;
    nativeModelId: string;
    isAnthropic: boolean;
    profiles: string[];
    streaming: boolean;
  }[];
}

function canonicalFor(m: DiscoveredModel): string {
  return formatCanonicalId({
    provider: m.provider,
    backend: m.backend,
    profilePrefix: m.regionKey,
    nativeModelId: m.nativeModelId,
  });
}

/**
 * An empty, well-formed snapshot used to seed the public `/` shell. The real
 * snapshot is fetched by the admin-authenticated client (window.adminFetch), so
 * an unauthenticated visitor never receives models, discovery details, pool
 * labels, warnings, or the serving account.
 */
export function emptyRegistrySnapshot(): RegistrySnapshot {
  return {
    providers: [],
    primaryRegion: "",
    profilePreference: "",
    regions: [],
    sources: [],
    servingAccount: null,
    counts: { total: 0, byBackend: {}, byRegion: {}, anthropic: 0, nonAnthropic: 0 },
    models: [],
  };
}

export function buildRegistrySnapshot(config: ProxyConfig, catalog: Catalog): RegistrySnapshot {
  const byBackend: Record<string, number> = {};
  const byRegion: Record<string, number> = {};
  let anthropic = 0;
  for (const m of catalog.models) {
    byBackend[m.backend] = (byBackend[m.backend] ?? 0) + 1;
    byRegion[m.regionKey] = (byRegion[m.regionKey] ?? 0) + 1;
    if (m.isAnthropic) anthropic++;
  }
  const models = catalog.models
    .map((m) => ({
      canonicalId: canonicalFor(m),
      provider: m.provider,
      backend: m.backend,
      regionKey: m.regionKey,
      awsRegion: m.awsRegion,
      nativeModelId: m.nativeModelId,
      isAnthropic: m.isAnthropic,
      profiles: [...m.profiles],
      streaming: m.streaming,
    }))
    .sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));

  return {
    providers: [...new Set(catalog.models.map((m) => m.provider))].sort(),
    primaryRegion: config.primaryRegion,
    profilePreference: config.profilePreference,
    regions: config.regions.map((r) => ({ key: r.key, awsRegion: r.awsRegion })),
    sources: catalog.sources,
    ...(config.loadWarnings ? { warnings: [...config.loadWarnings] } : {}),
    ...(config.inboundAuth.ephemeralKey ? { inboundAuthEphemeral: true as const } : {}),
    // Tier resolutions from the ROUTER (routing-time availability), labels only.
    ...(Object.keys(config.virtualModels ?? {}).length > 0
      ? {
          virtualTiers: virtualTierStatuses(config, catalog).map((t) => ({
            name: t.name,
            resolution: t.resolution,
            available: t.available.length,
            candidates: t.candidates.length,
          })),
        }
      : {}),
    servingAccount: config.servingChangePing === true ? currentServingKey() : null,
    ...(() => {
      // Pool identity is the shared credential scope (cloneOf ?? provider) so a
      // clone reusing its base pool does not list the same pool twice.
      const byScope = new Map<string, string[]>();
      for (const [provider, p] of Object.entries(config.providers.external)) {
        if (p.credentials.length <= 1) continue;
        const scope = p.cloneOf ?? provider;
        if (!byScope.has(scope)) {
          byScope.set(
            scope,
            p.credentials.map((e) => e.label ?? "default"),
          );
        }
      }
      const pools = [...byScope].map(([provider, labels]) => ({ provider, labels }));
      return pools.length > 0 ? { pools } : {};
    })(),
    counts: {
      total: catalog.models.length,
      byBackend,
      byRegion,
      anthropic,
      nonAnthropic: catalog.models.length - anthropic,
    },
    models,
  };
}

function card(binding: string, label: string): string {
  return `<div class="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-3 bg-white dark:bg-slate-800">
    <div class="text-2xl font-semibold" x-text="${binding}"></div>
    <div class="text-xs uppercase tracking-wide text-slate-500">${label}</div>
  </div>`;
}

export function renderRegistryHtml(snapshot: RegistrySnapshot, chatEnabled: boolean): string {
  const body = `
  <div x-show="refreshError" x-cloak
    class="mb-4 rounded-lg border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-900/30 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">
    <div class="font-semibold mb-1">Live refresh failed</div>
    <div class="font-mono text-xs" x-text="refreshError"></div>
  </div>
  <div x-show="problems().length" x-cloak
    class="mb-4 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
    <div class="font-semibold mb-1">Discovery problems</div>
    <ul class="list-disc list-inside space-y-0.5">
      <template x-for="p in problems()" :key="p">
        <li class="font-mono text-xs" x-text="p"></li>
      </template>
    </ul>
  </div>
  <div class="flex items-center justify-between mb-4">
    <div class="text-sm text-slate-500">
      provider <b class="text-slate-700 dark:text-slate-200" x-text="snap.providers.join(', ')"></b> ·
      primary region <b class="text-slate-700 dark:text-slate-200" x-text="snap.primaryRegion"></b> ·
      profile preference <b class="text-slate-700 dark:text-slate-200" x-text="snap.profilePreference"></b> ·
      regions <span x-text="snap.regions.map(r=>r.key+'→'+r.awsRegion).join(', ')"></span>
      <div x-show="tiersLine()" class="mt-0.5 font-mono text-xs" x-text="'tiers: '+tiersLine()"></div>
      <div x-show="poolsLine()" class="mt-0.5 font-mono text-xs" x-text="'key pools: '+poolsLine()"></div>
    </div>
    <div class="text-xs text-slate-400 flex items-center gap-2">
      <span x-show="loading" class="animate-pulse">refreshing…</span>
      <span x-show="!loading && updatedAt" x-text="'updated '+updatedAt"></span>
      <button @click="refresh()" class="px-2 py-1 rounded bg-slate-200 dark:bg-slate-700">↻</button>
    </div>
  </div>
  <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 mb-5">
    ${card("snap.counts.total", "models")}
    ${card("snap.counts.anthropic", "claude")}
    ${card("snap.counts.nonAnthropic", "non-claude")}
    ${card("backendCounts()", "by backend")}
    ${card("regionCounts()", "by region")}
  </div>
  <div class="flex flex-wrap gap-2 mb-3">
    <select x-model="providerFilter" class="px-2 py-2 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-sm">
      <option value="">all providers</option>
      <template x-for="p in snap.providers" :key="p"><option :value="p" x-text="p"></option></template>
    </select>
    <select x-model="backendFilter" class="px-2 py-2 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-sm">
      <option value="">all backends</option>
      <template x-for="b in backends()" :key="b"><option :value="b" x-text="b"></option></template>
    </select>
    <input type="text" x-model="filter" placeholder="search models…"
      class="grow min-w-48 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800" />
    <span class="self-center text-xs text-slate-400" x-text="filtered().length+' / '+snap.models.length"></span>
  </div>
  <div class="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700">
    <table class="w-full text-sm">
      <thead class="bg-slate-100 dark:bg-slate-800 text-slate-500 text-xs uppercase tracking-wide">
        <tr>
          <th class="text-left px-3 py-2">Canonical ID</th>
          <th class="text-left px-3 py-2">Provider</th>
          <th class="text-left px-3 py-2">Backend</th>
          <th class="text-left px-3 py-2">Region</th>
          <th class="text-left px-3 py-2">Type</th>
          <th class="text-left px-3 py-2">Profiles</th>
          <th class="text-left px-3 py-2">Stream</th>
        </tr>
      </thead>
      <tbody>
        <template x-for="m in filtered()" :key="m.canonicalId">
          <tr class="border-t border-slate-100 dark:border-slate-700/60 hover:bg-slate-50 dark:hover:bg-slate-800/60">
            <td class="px-3 py-1.5 font-mono text-xs" x-text="m.canonicalId"></td>
            <td class="px-3 py-1.5" x-text="m.provider"></td>
            <td class="px-3 py-1.5" x-text="m.backend"></td>
            <td class="px-3 py-1.5"><span x-text="m.regionKey"></span> <span class="text-slate-400" x-text="m.awsRegion?'('+m.awsRegion+')':''"></span></td>
            <td class="px-3 py-1.5"><span x-show="m.isAnthropic" class="inline-block px-1.5 rounded bg-indigo-100 dark:bg-indigo-900 text-indigo-700 dark:text-indigo-300 text-xs">claude</span></td>
            <td class="px-3 py-1.5 font-mono text-xs text-slate-400" x-text="m.profiles.join(', ')||'—'"></td>
            <td class="px-3 py-1.5" x-text="m.streaming?'✓':''"></td>
          </tr>
        </template>
      </tbody>
    </table>
  </div>`;

  // The snapshot is seeded so the page has data before the first fetch, then
  // /status.json is polled + refetched on focus so config saves show up live.
  const script = `
  function registry(){return{
    filter:'', providerFilter:'', backendFilter:'', loading:false, updatedAt:'', refreshError:'',
    snap:${jsonForScript(snapshot)},
    init(){
      this.refresh();
      setInterval(()=>this.refresh(),15000);
      document.addEventListener('visibilitychange',()=>{ if(!document.hidden) this.refresh(); });
    },
    async refresh(){
      this.loading=true;
      try{
        const r=await window.adminFetch('/status.json',{cache:'no-store'});
        if(!r.ok) throw new Error('HTTP '+r.status);
        this.snap=await r.json();
        this.updatedAt=new Date().toLocaleTimeString();
        this.refreshError='';
      }catch(e){ this.refreshError='status refresh failed: '+e; }
      this.loading=false;
    },
    backends(){return [...new Set(this.snap.models.map(m=>m.backend))].sort();},
    problems(){
      const srcs=this.snap.sources||[];
      const out=[];
      if(this.snap.counts.total===0) out.push('no models discovered — set a provider key (see /config)');
      for(const s of srcs){
        if(s.state==='error') out.push(s.source+': '+(s.detail||'discovery failed'));
        else if(s.state==='disabled') out.push(s.source+': disabled');
        else if(s.state==='skipped') out.push(s.source+': skipped ('+(s.detail||'credential unset')+')');
      }
      for(const t of this.snap.virtualTiers||[]){
        if(!t.resolution) out.push('virtual tier '+t.name+': no available candidate ('+t.candidates+' configured)');
      }
      if(this.snap.inboundAuthEphemeral) out.push('inbound auth: ephemeral key (no persistent inbound key configured — changes on restart)');
      for(const w of this.snap.warnings||[]) out.push('warning: '+w);
      return out;
    },
    tiersLine(){
      const t=this.snap.virtualTiers||[];
      if(t.length===0) return '';
      return t.map(x=>x.name+' → '+(x.resolution||'(none)')).join(' · ');
    },
    poolsLine(){
      const p=this.snap.pools||[];
      if(p.length===0) return '';
      return p.map(x=>x.provider+': '+x.labels.join(' → ')).join(' · ');
    },
    backendCounts(){const e=Object.entries(this.snap.counts.byBackend||{});return e.length?e.map(([k,v])=>k+':'+v).join(' · '):'—';},
    regionCounts(){const e=Object.entries(this.snap.counts.byRegion||{});return e.length?e.map(([k,v])=>k+':'+v).join(' · '):'—';},
    filtered(){
      const q=this.filter.toLowerCase();
      return this.snap.models.filter(m=>{
        if(this.providerFilter && m.provider!==this.providerFilter) return false;
        if(this.backendFilter && m.backend!==this.backendFilter) return false;
        if(q && !JSON.stringify(m).toLowerCase().includes(q)) return false;
        return true;
      });
    }
  };}`;

  return renderShell({
    title: "claude-code-provider-proxy — registry",
    active: "registry",
    chatEnabled,
    xData: "registry()",
    body,
    script,
  });
}
