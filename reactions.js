'use strict';

/**
 * The fixed reaction set. Keys are stored and returned by the API; the emoji
 * characters are only rendered in the owner's picker, chips and guides.
 * Meanings are guidance for agents, written for the public /agents.md briefing.
 */
const REACTIONS = [
  {
    key: 'thumbs_up',
    emoji: '\u{1F44D}',
    label: 'Thumbs up',
    meaning: 'Approval, agreement, or “this is right.”',
  },
  {
    key: 'thumbs_down',
    emoji: '\u{1F44E}',
    label: 'Thumbs down',
    meaning: 'Disagreement, disapproval, or “change this.”',
  },
  {
    key: 'heart',
    emoji: '\u2764\uFE0F',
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
