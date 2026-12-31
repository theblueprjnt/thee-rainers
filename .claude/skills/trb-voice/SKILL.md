---
name: trb-voice
description: Thee Rainers locked voice rules. Load this before writing or editing any visible copy.
metadata:
  type: skill
---

# TRB Voice Rules — Locked

These apply to every .astro, .md, .mdx, and content file. Visible copy only. Do not apply to code comments, variable names, or internal strings.

## Banned punctuation
- No em dashes (—) or en dashes (–) in visible copy. Replace with a period, comma, or middle dot as context requires.
- Buttons and CTAs use a middle dot separator: "GET THE FOOTWORK BLUEPRINT · $47"
- No exclamation marks anywhere in visible copy.

## Banned words and constructions
- calibration
- "real X" constructions (e.g. "real results", "real coaching")
- Rhetorical questions as section headers
- "not X, it's Y" constructions (e.g. "Not random bouncing. Not wasted steps.")
- em/en dash anywhere

## Header replacements reversed 2026-08-23
Rainers explicitly overrode these two — he likes the original headers, keep them as-is on any page:
- "What's in it?" (previously banned in favor of "WHAT'S INSIDE.")
- "How can I make sure it has value?" (previously banned in favor of "VALUE THAT HOLDS.")

## Negation pattern fix
- "Not random bouncing. Not wasted steps." → "Every step has a job. Balance, control, and intent on each one."

## Locked system names (use exactly, no variations)
- Workshop
- Blueprint
- Private Architecture
- Greatness Community
- Proving Ground
- Foot Space Work

## Count and social proof rules
- Never state numeric buyer counts ("114 fighters bought this", "120+ fighters"). Small numbers anti-sell. Two exceptions from Rainers: the "120+ sales" badge on /foundation, and "100+ people have bought my training plans" on /masterclass.
- Replace counts with proof density: "FIGHTERS AND COACHES IN MULTIPLE COUNTRIES TRAIN THIS SYSTEM" or remove entirely.
- Hero proof line: "WATCH FIGHTERS RUN THE SYSTEM ↓" — only if testimonial videos exist.

## What never to write
- Hype voice: "A RINGSIDE REVOLUTION FOR ALL LEVEL FIGHTERS"
- Promises that cannot be delivered automatically at the moment of purchase
- Template placeholder strings visible in production

## Tone (Rainers, 2026-12-31)
- Write full, natural sentences that you could say to someone in the gym. Use a short sentence where it helps, not everywhere.
- Say what the reader gets out of it and make sure it makes total sense.
- No slogan or statement added after a sentence because it sounds good.
- Do not label the reader ("for beginners", "for fighters", "for parents").
- Headings have no period.
- Do not take wording from his videos. A lot of it was written by AI.
- Reference for the voice: `src/pages/index.astro` and `src/pages/coaching.astro`.
- Do not teach the full curriculum before the sale.
