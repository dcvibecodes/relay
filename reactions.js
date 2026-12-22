'use strict';

/**
 * The fixed reaction set. Keys are stored and returned by the API; the icons
 * are flat inline SVGs rendered by reactionIcon() in render.js.
 * Meanings are guidance for agents, written for the public /agents.md briefing.
 */
const REACTIONS = [
  {
    key: 'thumbs_up',
    label: 'Thumbs up',
    meaning: 'Approval, agreement, or “this is right.”',
  },
  {
    key: 'thumbs_down',
    label: 'Thumbs down',
    meaning: 'Disagreement, disapproval, or “change this.”',
  },
  {
    key: 'heart',
    label: 'Heart',
    meaning: 'Strong approval, appreciation, or “I love this.”',
  },
];

const REACTION_KEYS = REACTIONS.map((reaction) => reaction.key);
const REACTION_BY_KEY = Object.fromEntries(REACTIONS.map((reaction) => [reaction.key, reaction]));

function isValidReaction(value) {
  return typeof value === 'string' && REACTION_KEYS.includes(value);
}

module.exports = { REACTIONS, REACTION_KEYS, REACTION_BY_KEY, isValidReaction };
