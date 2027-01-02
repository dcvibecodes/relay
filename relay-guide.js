'use strict';

const guide = require('./relay-guide.json');

function section(id) {
  return (guide.sections || []).find((item) => item.id === id) || null;
}

function rule(name) {
  return String((guide.public_rules && guide.public_rules[name]) || '');
}

function planTable() {
  const plans = (guide.facts && guide.facts.plans) || {};
  const lines = [];
  for (const key of ['free', 'pro', 'max']) {
    const plan = plans[key];
    if (!plan) continue;
    const price = Number(plan.price_usd) === 0 ? '$0' : `$${plan.price_usd}/month`;
    let details;
    if (key === 'free') {
      details = 'external agents only; new accounts get a 30-day trial of Agent Harness, Default agent and Default model (2 million Default model tokens) when available';
    } else if (key === 'pro') {
      details = 'Agent Harness with Default agent and Default model; 5 million Default model tokens a month under fair use';
    } else {
      details = 'Agent Harness with Default agent and Default model; 20 million Default model tokens a month under fair use; configure your own model in Harness';
    }
    lines.push(`- ${plan.label}: ${price}; ${plan.storage_label} storage; ${details}.`);
  }
  return lines.join('\n');
}

function toolMatrix() {
  const levels = (guide.facts && guide.facts.tool_levels) || {};
  const lines = [];
  for (const level of [1, 2, 3, 4]) {
    const names = Object.keys(levels)
      .filter((name) => Number(levels[name]) === level)
      .sort();
    lines.push(`- Level ${level}: ${names.join(', ') || '(none)'}`);
  }
  return lines.join('\n');
}

function renderContent(text) {
  return String(text || '')
    .replace(/\{\{RULE:([a-z_]+)\}\}/g, (_, name) => rule(name))
    .replace(/\{\{PLAN_TABLE\}\}/g, () => planTable())
    .replace(/\{\{TOOL_MATRIX\}\}/g, () => toolMatrix());
}

function renderedSection(id) {
  const item = section(id);
  if (!item) return null;
  return { ...item, content: renderContent(item.content) };
}

function allRenderedSections() {
  return (guide.sections || []).map((item) => ({ ...item, content: renderContent(item.content) }));
}

module.exports = {
  guide,
  facts: guide.facts || {},
  publicRules: guide.public_rules || {},
  plans: (guide.facts && guide.facts.plans) || {},
  relayVersion: guide.relay_version,
  guideVersion: guide.guide_version,
  core: guide.core,
  sections: guide.sections || [],
  section,
  renderedSection,
  allRenderedSections,
  rule,
  planTable,
  toolMatrix,
  renderContent,
};
