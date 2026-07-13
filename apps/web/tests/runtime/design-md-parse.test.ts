import { describe, expect, it } from 'vitest';

import { parseDesignMd } from '../../src/runtime/design-md-parse';

// The brand-generated emitter shape (apps/daemon/src/brands/design-md.ts):
// YAML frontmatter + `## Color Palette` table + `## Typography` font lines +
// `## Voice & Tone` / `## Imagery` / `## Layout`. The web parser must round-trip
// this so a brand-derived design system renders its modules.
const BRAND_EMITTER_MD = [
  '---',
  'name: "The Economist"',
  'category: Brands',
  'surface: web',
  'colors:',
  '  economist-red: "#e3120b"',
  '  ink: "#0d0d0d"',
  '---',
  '',
  '# The Economist',
  '> Category: Brands',
  '> Surface: web',
  '*Go beyond breaking news*',
  'The Economist is a weekly newspaper covering world politics and economics.',
  '',
  '## Color Palette',
  '',
  '| Role | Name | Hex | Usage |',
  '| --- | --- | --- | --- |',
  '| accent | Economist Red | `#E3120B` | masthead, links, CTAs |',
  '| foreground | Ink | `#0D0D0D` | primary text |',
  '',
  '## Typography',
  '',
  '- **Display:** EconomistSans — weights 400, 700 — fallbacks: Source Sans 3, system-ui',
  '- **Body:** EconomistSerif — weights 400 — fallbacks: Georgia, serif',
  '',
  '## Voice & Tone',
  '',
  '- **Adjectives:** authoritative, incisive, witty',
  '- **Tone:** Plain, confident and analytical with a dry wit.',
  '',
  '### Messaging pillars',
  '- Go beyond breaking news',
  '- A single, coherent editorial voice',
  '',
  '### Vocabulary',
  '- **Use:** leader, why it matters',
  '- **Avoid:** clickbait, emoji',
  '',
  '## Imagery',
  '',
  '- **Style:** Bold conceptual editorial illustration.',
  '- **Subjects:** world leaders, markets',
  '- **Treatment:** flat colour over ink line',
  '- **Avoid:** stock-photo clichés',
  '',
  '## Layout',
  '',
  '- **Radius:** 0px',
  '- **Border weight:** 1px',
  '- **Spacing:** 8px baseline grid',
  '',
  '### Posture rules',
  '- White ground, near-black text, thin grey hairlines.',
].join('\n');

// A bundled preset shape (design-systems/*/DESIGN.md): numbered headings, bullet
// palette + `Families: primary=…` typography, no Voice/Imagery sections.
const PRESET_MD = [
  '# Design System Inspired by Agentic',
  '',
  '> Category: Themed & Unique',
  '> Conversational AI-first interface.',
  '',
  '## 2. Color',
  '',
  '- **Primary:** `#FF5701` — Token from style foundations.',
  '- **Surface:** `#FFFFFF` — Large backgrounds and cards.',
  '- **Text:** `#111827` — Body copy.',
  '',
  '## 3. Typography',
  '',
  '- **Families:** primary=Playfair Display, display=Playfair Display, mono=JetBrains Mono',
  '- **Weights:** 400, 600, 700',
].join('\n');

const RETURNING_AI_MD = [
  '# Design System Inspired by ReturningAI',
  '',
  '## 1. Visual Theme & Atmosphere',
  '',
  'Dense, dark broker operations UI with restrained accents and product-first composition.',
  '',
  'Avoid:',
  '- decorative gradients',
  '- generic marketing heroes',
  '',
  '## 2. Color',
  '',
  '| OD token | Black Beauty | Source |',
  '|---|---|---|',
  '| `--accent` | `#e5971d` | `--accent-1` |',
  '',
  '## 3. Typography',
  '',
  '- **Primary:** `Roboto`. Load it before component CSS with',
  '  `@import url("https://fonts.googleapis.com/css2?family=Roboto:wght@400;500;600;700&display=swap");`.',
  '  Fallback: `system-ui, -apple-system, sans-serif`.',
  '- **Display:** Roboto Medium / Bold — same family, weight differentiation. The broker context is "trading dashboard", not editorial.',
  '- **Weights:** 400, 500, 600, 700',
  '',
  '## 4. Spacing & Grid',
  '',
  '- **Spacing:** 4px base grid',
  '- **Radius:** 6px controls',
  '',
  '## 8. Voice & Brand',
  '',
  '- "Traders," not "users." "Communities," not "tenants."',
  '- Error language is precise and operational.',
].join('\n');

const RETURNING_AI_LIGHT_MD = [
  '# Design System Inspired by ReturningAI Light',
  '',
  '## 1. Visual Theme',
  '',
  'ReturningAI Light is dense, high-contrast, precise, and data-ready. It should feel like a serious product interface without assuming a specific industry.',
  '',
  'Avoid:',
  '- decorative gradients or blobs',
  '- playful achievement language',
  '',
  '## 2. Core Tokens',
  '',
  '| Role | Token | Value | Use |',
  '|---|---|---:|---|',
  '| Page background | `--background-1` | `#141414` | Main canvas |',
  '| Primary accent | `--accent-1` | `#e5971d` | Primary action |',
  '',
  '## 3. Typography',
  '',
  'Use Roboto for both display and body.',
  '- Font stack: `Roboto, system-ui, -apple-system, sans-serif`',
  '- Font import: `Roboto:wght@400;500;600;700`',
  '',
  '## 4. Layout',
  '',
  '- Outer page padding: `24px` to `32px`',
  '- Border radius: `6px` for controls, `8px` for panels',
  '- Border: `1px solid var(--divider-1)`',
].join('\n');

describe('parseDesignMd', () => {
  it('round-trips the brand emitter DESIGN.md shape', () => {
    const parsed = parseDesignMd(BRAND_EMITTER_MD);

    expect(parsed.name).toBe('The Economist');
    expect(parsed.tagline).toBe('Go beyond breaking news');
    expect(parsed.description).toContain('weekly newspaper');

    // Color table wins over frontmatter; hexes normalize to lowercase.
    const accent = parsed.colors.find((c) => c.hex === '#e3120b');
    expect(accent?.name).toBe('Economist Red');
    expect(accent?.usage).toContain('masthead');
    expect(parsed.colors.some((c) => c.hex === '#0d0d0d')).toBe(true);

    expect(parsed.typography.display?.family).toBe('EconomistSans');
    expect(parsed.typography.display?.weights).toContain(400);
    expect(parsed.typography.display?.fallbacks).toContain('Source Sans 3');
    expect(parsed.typography.body?.family).toBe('EconomistSerif');

    expect(parsed.voice.adjectives).toContain('authoritative');
    expect(parsed.voice.tone).toContain('dry wit');
    expect(parsed.voice.messagingPillars).toContain('Go beyond breaking news');
    expect(parsed.voice.vocabulary.use).toContain('leader');
    expect(parsed.voice.vocabulary.avoid).toContain('emoji');

    expect(parsed.imagery.style).toContain('editorial illustration');
    expect(parsed.imagery.subjects).toContain('markets');

    expect(parsed.layout.radius).toBe('0px');
    expect(parsed.layout.spacing).toContain('baseline grid');
    expect(parsed.layout.postureRules.length).toBeGreaterThan(0);
  });

  it('falls back to frontmatter colors when no palette table exists', () => {
    const md = ['---', 'name: "Acme"', 'colors:', '  brand: "#123456"', '---', '', '# Acme'].join('\n');
    const parsed = parseDesignMd(md);
    expect(parsed.colors).toHaveLength(1);
    expect(parsed.colors[0]?.hex).toBe('#123456');
  });

  it('parses the bundled preset DESIGN.md shape (numbered headings, bullet palette)', () => {
    const parsed = parseDesignMd(PRESET_MD);

    expect(parsed.name).toBe('Design System Inspired by Agentic');
    expect(parsed.category).toBe('Themed & Unique');

    expect(parsed.colors.map((c) => c.hex)).toEqual(
      expect.arrayContaining(['#ff5701', '#ffffff', '#111827']),
    );
    const primary = parsed.colors.find((c) => c.hex === '#ff5701');
    expect(primary?.role).toBe('accent');

    expect(parsed.typography.display?.family).toBe('Playfair Display');
    expect(parsed.typography.mono?.family).toBe('JetBrains Mono');
    expect(parsed.typography.display?.weights).toEqual(expect.arrayContaining([400, 600, 700]));
  });

  it('parses the current ReturningAI prose, typography, voice, and visual guidance', () => {
    const parsed = parseDesignMd(RETURNING_AI_MD);

    expect(parsed.colors.some((color) => color.hex === '#e5971d')).toBe(true);
    expect(parsed.typography.display?.family).toBe('Roboto');
    expect(parsed.typography.body?.family).toBe('Roboto');
    expect(parsed.typography.body?.fallbacks).toContain('system-ui');
    expect(parsed.typography.body?.googleFontsUrl).toContain('family=Roboto');
    expect(parsed.typography.display?.family).not.toContain('trading dashboard');
    expect(parsed.voice.tone).toContain('Traders');
    expect(parsed.voice.messagingPillars).toContain('Error language is precise and operational.');
    expect(parsed.imagery.style).toContain('Dense, dark broker operations UI');
    expect(parsed.imagery.avoid).toContain('decorative gradients');
    expect(parsed.layout.radius).toContain('6px controls');
    expect(parsed.layout.spacing).toContain('4px base grid');
  });

  it('parses ReturningAI Light core-token tables and prose-led font and tone guidance', () => {
    const parsed = parseDesignMd(RETURNING_AI_LIGHT_MD);

    expect(parsed.colors.map((color) => color.hex)).toEqual(
      expect.arrayContaining(['#141414', '#e5971d']),
    );
    expect(parsed.typography.display?.family).toBe('Roboto');
    expect(parsed.typography.body?.family).toBe('Roboto');
    expect(parsed.typography.body?.fallbacks).toContain('system-ui');
    expect(parsed.voice.tone).toContain('dense, high-contrast');
    expect(parsed.imagery.avoid).toContain('decorative gradients or blobs');
    expect(parsed.layout.radius).toContain('6px');
    expect(parsed.layout.borderWeight).toContain('1px solid');
  });

  it('returns empty modules for an empty document without throwing', () => {
    const parsed = parseDesignMd('');
    expect(parsed.colors).toEqual([]);
    expect(parsed.typography.display).toBeUndefined();
    expect(parsed.voice.adjectives).toEqual([]);
  });

  it('does not expose internal HTML provenance comments as identity copy', () => {
    const parsed = parseDesignMd([
      '# ReturningAI',
      '',
      '<!--',
      'GENERATED-REFERENCE: internal source stamps and maintainer notes.',
      '-->',
      '',
      '> Category: Fintech',
      '> Public-facing product design guidance.',
    ].join('\n'));

    expect(parsed.description).toContain('Public-facing product design guidance.');
    expect(parsed.description).not.toContain('GENERATED-REFERENCE');
    expect(parsed.description).not.toContain('<!--');
  });
});
