/** Reads limits the user states in chat, so Genie enforces them even if the model forgets to. English and Hinglish. */
import type { Diet } from './rules.js';

const WORDS: [RegExp, string[]][] = [
  [/\b(peanuts?|groundnuts?|moongphali|mungfali)\b/i, ['peanut']],
  [/\b(tree[ -]?nuts?|cashews?|kaju|almonds?|badam)\b/i, ['tree_nut']],
  [/(?<!pea|ground|tree |tree-)\bnuts?\b/i, ['peanut', 'tree_nut']],
  [/\b(dairy|milk|doodh|lactose)\b/i, ['dairy']],
  [/\b(gluten|wheat)\b/i, ['gluten']],
  [/\b(soy|soya)\b/i, ['soy']],
  [/\beggs?\b|\banda\b/i, ['egg']],
  [/\b(shell ?fish|prawns?|seafood)\b/i, ['shellfish']],
];
const PHRASES = [
  /\b(?:no|without|avoid|allergic to|allergy to|hold the)\b([^.;!?]*?)(?=[.;!?]|\bbut\b|\badd\b|$)/gi,
  /([a-z]+(?: [a-z]+)?)[ -](?:free|allergy|nahin?|mat)\b/gi,
];

export interface Limits { avoid: string[]; diet?: Diet; maxTotal?: number; maxEta?: number }

export function readLimits(text: string): Limits {
  const avoid = new Set<string>();
  for (const re of PHRASES) for (const m of text.matchAll(re)) {
    for (const [word, names] of WORDS) if (word.test(m[1])) names.forEach((n) => avoid.add(n));
  }
  const diet: Diet | undefined =
    /\bjain\b/i.test(text) ? 'jain'
      : /\beggetarian\b/i.test(text) ? 'eggetarian'
        : /\b(?:i'?m|i am|we are|we're)\s+(?:a\s+)?(?:pure\s+)?veg(?:etarian|an)?\b|\b(?:pure veg|veg only|only veg|veg hoon|shakahari)\b|\bvegetarian\b(?!\s+nahi)/i.test(text)
          ? 'veg' : undefined;
  const money =
    /(?:under|below|less than|within|max(?:imum)?|upto|up to|budget(?: is| of)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\d)(?!\s*(?:min|km))/i.exec(text) ??
    /(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:rupees|rupaye|rs)?\s*(?:ke andar|se kam|tak)\b/i.exec(text);
  const eta = /(\d{1,3})\s*(?:min|mins|minutes|minute)\b/i.exec(text);
  return { avoid: [...avoid], diet, maxTotal: money ? Number(money[1]) : undefined, maxEta: eta ? Number(eta[1]) : undefined };
}

/** Deliberately narrow: "yes but make it two" is not a yes. */
export const isYes = (text: string) =>
  /^\s*(?:(?:yes|yep|yeah|haan|haa|ha|ji haan|haan ji)(?:,?\s*(?:please|confirm|place (?:it|the order|my order)|go ahead|order kar do|kar do))?|confirm(?:ed)?(?: the order| it)?|place (?:it|the order|my order)|go ahead|order kar do|kar do)[\s.!]*$/i.test(text);

export function unservedCuisine(text: string): string | null {
  return /\b(italian|pizzas?|pasta|burgers?|sushi|japanese|mexican|tacos?|thai|korean|continental|momos?)\b/i.exec(text)?.[1].toLowerCase() ?? null;
}

export const isHinglish = (text: string) =>
  /\b(chahiye|hai|hain|kuch|khana|mujhe|karo|nahi|nahin|dikhao|mangao|wala|andar|banakar|banake|banao|batao|de do)\b/i.test(text);
