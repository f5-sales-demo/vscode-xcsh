import * as fs from 'node:fs';
import * as path from 'node:path';

const EXPECTED_LOCALES = ['en', 'fr', 'es', 'de', 'pt-br', 'ja', 'ko', 'zh-cn', 'zh-tw', 'ar', 'it', 'hi', 'th'];

const l10nDir = path.resolve(__dirname, '..', '..', '..', 'l10n');
const nlsDir = path.resolve(__dirname, '..', '..', '..');

describe('i18n locale coverage', () => {
  test('l10n directory exists', () => {
    expect(fs.existsSync(l10nDir)).toBe(true);
  });

  test('base English bundle exists', () => {
    const file = path.join(l10nDir, 'bundle.l10n.json');
    expect(fs.existsSync(file)).toBe(true);
  });

  test('has a bundle file for every non-English locale', () => {
    const missing: string[] = [];
    for (const slug of EXPECTED_LOCALES) {
      if (slug === 'en') {
        continue;
      }
      const file = path.join(l10nDir, `bundle.l10n.${slug}.json`);
      if (!fs.existsSync(file)) {
        missing.push(slug);
      }
    }
    expect(missing).toEqual([]);
  });

  test.each(EXPECTED_LOCALES.filter((locale) => locale !== 'en'))('%s localization overrides are strings', (locale) => {
    // VS Code falls back to English for keys omitted by a locale.
    for (const file of [
      path.join(l10nDir, `bundle.l10n.${locale}.json`),
      path.join(nlsDir, `package.nls.${locale}.json`),
    ]) {
      const overrides = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(overrides).toEqual(expect.any(Object));
      expect(Array.isArray(overrides)).toBe(false);
      expect(Object.values(overrides).every((value) => typeof value === 'string')).toBe(true);
    }
  });

  test('explicit resource type displayNames have keys in the English l10n bundle', () => {
    const baseFile = path.join(l10nDir, 'bundle.l10n.json');
    const bundleKeys = new Set(Object.keys(JSON.parse(fs.readFileSync(baseFile, 'utf-8'))));

    const resourceTypesFile = path.resolve(__dirname, '..', '..', 'api', 'resourceTypes.ts');
    const source = fs.readFileSync(resourceTypesFile, 'utf-8');
    const displayNameRegex = /displayName:\s*'([^']+)'/g;
    const matches = source.matchAll(displayNameRegex);
    const missing: string[] = [];
    for (const match of matches) {
      const name = match[1] as string;
      if (!bundleKeys.has(name)) {
        missing.push(name);
      }
    }

    expect(missing).toEqual([]);
  });

  test('both F5 login palette commands display the current localized title', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(nlsDir, 'package.json'), 'utf-8')) as {
      contributes: { commands: Array<{ command: string; title: string }> };
    };
    const englishContents = fs.readFileSync(path.join(nlsDir, 'package.nls.json'), 'utf-8');
    const english = JSON.parse(englishContents) as Record<string, string>;
    for (const id of ['xcsh.applyLoginPrototype', 'xcsh.openLoginPicker']) {
      const command = manifest.contributes.commands.find((entry) => entry.command === id);
      expect(command?.title).toBe('%command.openLoginPicker.title%');
    }
    expect(english['command.openLoginPicker.title']).toBe('Apply F5 Login Profile');
  });

  test('English package strings cover the extension manifest', () => {
    const english = JSON.parse(fs.readFileSync(path.join(nlsDir, 'package.nls.json'), 'utf-8'));
    const manifest = fs.readFileSync(path.join(nlsDir, 'package.json'), 'utf-8');
    const keys = [...manifest.matchAll(/%[\w.-]+%/g)].map((match) => match[0].slice(1, -1));
    expect(keys.length).toBeGreaterThan(0);
    const missing = [...new Set(keys)].filter((key) => typeof english[key] !== 'string');
    expect(missing).toEqual([]);
  });
});
