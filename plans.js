'use strict';

const relayGuide = require('./relay-guide');

const facts = relayGuide.facts || {};
const DAY_MS = 24 * 60 * 60 * 1000;
const PLAN_NAMES = ['free', 'pro', 'max'];
const TRIAL_DAYS = Number(facts.trial_days) || 30;
const TRIAL_TOKENS = Number(facts.trial_tokens) || 2000000;
const TRIAL_BANNER_DAYS = Number(facts.trial_banner_days) || 7;
const PLAN_CONFIG = {
  free: { label: 'Free', monthlyDefaultTokens: 0, harness: false, defaultModel: false, ownModel: false },
  pro: {
    label: 'Relay Pro',
    monthlyDefaultTokens: Number(facts.plans && facts.plans.pro && facts.plans.pro.monthly_default_tokens) || 5000000,
    harness: true,
    defaultModel: true,
    ownModel: false,
  },
  max: {
    label: 'Relay Max',
    monthlyDefaultTokens: Number(facts.plans && facts.plans.max && facts.plans.max.monthly_default_tokens) || 20000000,
    harness: true,
    defaultModel: true,
    ownModel: true,
  },
};
const FORMAT_TOKENS = new Intl.NumberFormat('en-US');

function normalizePlan(value) {
  return PLAN_NAMES.includes(value) ? value : 'free';
}

function planConfig(plan) {
  return PLAN_CONFIG[normalizePlan(plan)];
}

function isoDate(value) {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function addTrialDays(start) {
  const startDate = isoDate(start) || new Date();
  return new Date(startDate.getTime() + TRIAL_DAYS * DAY_MS);
}

function trialWindow(now) {
  const start = isoDate(now) || new Date();
  return { start, end: addTrialDays(start) };
}

function monthWindow(nowMs, planStartedAt) {
  const d = new Date(nowMs);
  const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const endMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const started = isoDate(planStartedAt);
  const lower = started && started.getTime() > startMs && started.getTime() < endMs ? started.getTime() : startMs;
  return {
    startedAt: new Date(lower).toISOString(),
    resetsAt: new Date(endMs).toISOString(),
    endMs,
  };
}

function defaultModelReady(provider) {
  return Boolean(
    provider &&
      (provider.configured || provider.has_key) &&
      provider.enabled &&
      provider.base_url &&
      provider.model &&
      provider.has_key !== false,
  );
}

function effectiveCeiling(limit, provider) {
  const adminCap = Math.max(0, Number(provider && provider.max_monthly_tokens) || 0);
  const base = Math.max(0, Number(limit) || 0);
  if (base <= 0) return adminCap;
  if (adminCap <= 0) return base;
  return Math.min(base, adminCap);
}

function computeEntitlement(owner, options = {}) {
  const now = isoDate(options.now) || new Date();
  const nowMs = now.getTime();
  const plan = normalizePlan(owner && owner.plan);
  const isAdmin = Boolean(owner && owner.is_admin);
  const provider = options.provider || null;
  const providerReady = defaultModelReady(provider);
  const trialStarted = isoDate(owner && owner.trial_started_at);
  const trialEnds = isoDate(owner && owner.trial_ends_at);
  const hasTrial = Boolean(trialStarted && trialEnds && trialEnds.getTime() > trialStarted.getTime());
  const trialActive = hasTrial && nowMs >= trialStarted.getTime() && nowMs < trialEnds.getTime();
  const trialExpired = hasTrial && nowMs >= trialEnds.getTime();
  const trialEndingSoon = trialActive && trialEnds.getTime() - nowMs <= TRIAL_BANNER_DAYS * DAY_MS;

  const harnessOverride = (owner && owner.harness_access_override) || null;
  const defaultOverride = (owner && owner.managed_access_override) || null;
  const harnessBlocked = !isAdmin && harnessOverride === 'block';
  const defaultBlocked = !isAdmin && defaultOverride === 'block';
  const harnessForced = harnessOverride === 'allow';
  const defaultForced = defaultOverride === 'allow';
  const config = planConfig(plan);
  const grandfatheredOwn = Boolean(owner && Number(owner.own_model_grandfathered) === 1);

  let harnessPolicy = isAdmin || config.harness;
  let defaultPolicy = isAdmin || config.defaultModel;
  let ownPolicy = isAdmin || config.ownModel || grandfatheredOwn;
  let source = isAdmin ? 'admin' : config.harness ? 'plan' : 'none';

  if (!isAdmin && plan === 'free' && trialActive) {
    harnessPolicy = true;
    defaultPolicy = true;
    source = 'trial';
  }
  if (harnessForced) {
    harnessPolicy = true;
    if (source === 'none' || source === 'trial') source = 'override';
  }
  if (defaultForced) {
    harnessPolicy = true;
    defaultPolicy = true;
    if (source === 'none' || source === 'trial') source = 'override';
  }
  if (harnessBlocked) {
    harnessPolicy = false;
    defaultPolicy = false;
    ownPolicy = false;
    source = 'blocked';
  }
  if (defaultBlocked) defaultPolicy = false;
  const defaultModelPolicy = Boolean(defaultPolicy && harnessPolicy);
  if (!providerReady) {
    // Feature access can remain, but the Default model itself cannot be used.
    defaultPolicy = false;
  }
  if (!harnessPolicy) {
    defaultPolicy = false;
    ownPolicy = false;
  }

  let allowanceKind = 'none';
  let allowancePolicyLimit = 0;
  let allowanceStartedAt = null;
  let allowanceResetsAt = null;
  if (defaultPolicy && harnessPolicy) {
    if (source === 'trial') {
      allowanceKind = 'trial';
      allowancePolicyLimit = TRIAL_TOKENS;
      allowanceStartedAt = trialStarted.toISOString();
      allowanceResetsAt = trialEnds.toISOString();
    } else if (plan === 'pro' || plan === 'max' || isAdmin) {
      allowanceKind = 'monthly';
      allowancePolicyLimit = isAdmin ? PLAN_CONFIG.max.monthlyDefaultTokens : config.monthlyDefaultTokens;
      const month = monthWindow(nowMs, owner && owner.plan_started_at);
      allowanceStartedAt = month.startedAt;
      allowanceResetsAt = month.resetsAt;
    } else if (defaultForced) {
      allowanceKind = 'override_monthly';
      allowancePolicyLimit = TRIAL_TOKENS;
      const month = monthWindow(nowMs, null);
      allowanceStartedAt = month.startedAt;
      allowanceResetsAt = month.resetsAt;
    }
  }
  const allowanceLimit = effectiveCeiling(allowancePolicyLimit, provider);

  let banner = null;
  if (!isAdmin && plan === 'free' && providerReady && !harnessForced && !defaultForced && !harnessBlocked && !defaultBlocked && hasTrial) {
    const state = trialExpired ? 'trial_ended' : trialEndingSoon ? 'trial_ending' : 'trial_active';
    banner = {
      state,
      trialStartedAt: trialStarted.toISOString(),
      trialEndsAt: trialEnds.toISOString(),
      endingSoon: trialEndingSoon,
    };
  }
  const dismissed = new Set(Array.isArray(options.dismissedBannerStates) ? options.dismissedBannerStates : []);
  if (banner && dismissed.has(banner.state)) banner = null;

  return {
    plan,
    planLabel: isAdmin ? 'Admin' : config.label,
    isAdmin,
    providerReady,
    trial: {
      hasTrial,
      startedAt: hasTrial ? trialStarted.toISOString() : null,
      endsAt: hasTrial ? trialEnds.toISOString() : null,
      active: trialActive,
      expired: trialExpired,
      endingSoon: trialEndingSoon,
      daysLeft: trialActive ? Math.max(0, Math.ceil((trialEnds.getTime() - nowMs) / DAY_MS)) : 0,
    },
    harnessAllowed: Boolean(harnessPolicy),
    defaultModelPolicy,
    defaultModelAllowed: Boolean(defaultPolicy && harnessPolicy && providerReady),
    ownModelAllowed: Boolean(ownPolicy && harnessPolicy),
    harnessSource: source,
    defaultSource: source,
    allowance: {
      kind: allowanceKind,
      limit: allowanceLimit,
      policyLimit: allowancePolicyLimit,
      startedAt: allowanceStartedAt,
      resetsAt: allowanceResetsAt,
    },
    banner,
    now: now.toISOString(),
  };
}

function harnessPayload(owner, entitlement) {
  const ent = entitlement;
  return {
    owner_id: owner.id,
    plan: ent.plan,
    harness_allowed: ent.harnessAllowed,
    managed_allowed: ent.defaultModelAllowed,
    own_model_allowed: ent.ownModelAllowed,
    harness_source: ent.harnessSource,
    default_source: ent.defaultSource,
    trial_started_at: ent.trial.startedAt || '',
    trial_ends_at: ent.trial.endsAt || '',
    plan_started_at: owner.plan_started_at || '',
    allowance_kind: ent.allowance.kind,
    allowance_limit: ent.allowance.limit,
    allowance_started_at: ent.allowance.startedAt || '',
    allowance_resets_at: ent.allowance.resetsAt || '',
  };
}

function formatTokenCount(value) {
  return FORMAT_TOKENS.format(Math.max(0, Number(value) || 0));
}

module.exports = {
  DAY_MS,
  PLAN_NAMES,
  TRIAL_DAYS,
  TRIAL_TOKENS,
  TRIAL_BANNER_DAYS,
  PLAN_CONFIG,
  normalizePlan,
  planConfig,
  addTrialDays,
  trialWindow,
  monthWindow,
  defaultModelReady,
  effectiveCeiling,
  computeEntitlement,
  harnessPayload,
  formatTokenCount,
};
