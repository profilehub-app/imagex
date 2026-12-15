import {
  S1_STUDIO_TRANSLATIONS_EN_US,
  S1_STUDIO_TRANSLATIONS_PT_BR,
} from './studio_fragments/s1_mediabin_codecs';

export type StudioLanguage = 'pt-BR' | 'en-US';

export const STUDIO_TRANSLATIONS_PT_BR = {
  ...S1_STUDIO_TRANSLATIONS_PT_BR,
} as const;

export const STUDIO_TRANSLATIONS_EN_US: Record<
  keyof typeof STUDIO_TRANSLATIONS_PT_BR,
  string
> = {
  ...S1_STUDIO_TRANSLATIONS_EN_US,
};

export type StudioTranslationKey = keyof typeof STUDIO_TRANSLATIONS_PT_BR;

export const STUDIO_TRANSLATIONS: Record<
  StudioLanguage,
  Record<StudioTranslationKey, string>
> = {
  'pt-BR': STUDIO_TRANSLATIONS_PT_BR,
  'en-US': STUDIO_TRANSLATIONS_EN_US,
};

export function tStudio(
  lang: StudioLanguage,
  key: StudioTranslationKey,
  params?: Record<string, string | number>
): string {
  const dict = STUDIO_TRANSLATIONS[lang] ?? STUDIO_TRANSLATIONS['pt-BR'];
  let template = dict[key] ?? STUDIO_TRANSLATIONS['en-US'][key] ?? String(key);
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      template = template.replace(
        new RegExp(`\\{${paramKey}\\}`, 'g'),
        String(value)
      );
    }
  }
  return template;
}
