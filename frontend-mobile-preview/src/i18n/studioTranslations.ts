import {
  S1_STUDIO_TRANSLATIONS_EN_US,
  S1_STUDIO_TRANSLATIONS_PT_BR,
} from './studio_fragments/s1_mediabin_codecs';
import {
  S2_STUDIO_TRANSLATIONS_EN_US as S2_TIMELINE_TRANSLATIONS_EN_US,
  S2_STUDIO_TRANSLATIONS_PT_BR as S2_TIMELINE_TRANSLATIONS_PT_BR,
} from './studio_fragments/s2_timeline_workspace';
import {
  S2_STUDIO_TRANSLATIONS_EN_US as S2_WEBGL_AUDIO_TRANSLATIONS_EN_US,
  S2_STUDIO_TRANSLATIONS_PT_BR as S2_WEBGL_AUDIO_TRANSLATIONS_PT_BR,
} from './studio_fragments/s2_webgl_audio';
import {
  S3_COLOR_SCOPES_TRANSLATIONS_EN_US,
  S3_COLOR_SCOPES_TRANSLATIONS_PT_BR,
} from './studio_fragments/s3_color_scopes';
import {
  S3_TRACKING_STABILIZE_EN_US,
  S3_TRACKING_STABILIZE_PT_BR,
} from './studio_fragments/s3_tracking_stabilize';
import {
  S3_RESTORATION_SPEED_TRANSLATIONS_EN_US,
  S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR,
} from './studio_fragments/s3_restoration_speed';
import {
  S3_STITCH_THEME_EN_US,
  S3_STITCH_THEME_PT_BR,
} from './studio_fragments/s3_stitch_theme';

export type StudioLanguage = 'pt-BR' | 'en-US';

export const STUDIO_TRANSLATIONS_PT_BR = {
  ...S1_STUDIO_TRANSLATIONS_PT_BR,
  ...S2_TIMELINE_TRANSLATIONS_PT_BR,
  ...S2_WEBGL_AUDIO_TRANSLATIONS_PT_BR,
  ...S3_COLOR_SCOPES_TRANSLATIONS_PT_BR,
  ...S3_TRACKING_STABILIZE_PT_BR,
  ...S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR,
  ...S3_STITCH_THEME_PT_BR,
} as const;

export const STUDIO_TRANSLATIONS_EN_US: Record<
  keyof typeof STUDIO_TRANSLATIONS_PT_BR,
  string
> = {
  ...S1_STUDIO_TRANSLATIONS_EN_US,
  ...S2_TIMELINE_TRANSLATIONS_EN_US,
  ...S2_WEBGL_AUDIO_TRANSLATIONS_EN_US,
  ...S3_COLOR_SCOPES_TRANSLATIONS_EN_US,
  ...S3_TRACKING_STABILIZE_EN_US,
  ...S3_RESTORATION_SPEED_TRANSLATIONS_EN_US,
  ...S3_STITCH_THEME_EN_US,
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
