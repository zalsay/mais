import { describe, expect, it } from 'vitest'
import {
  computeAppearanceCssVars,
  createDefaultAppearance,
  normalizeAppearanceSettings,
  resolveThemeVariant,
  useAppearanceSettings,
} from '../src/utils/appearance.js'

describe('appearance customization', () => {
  it('resolves system theme variant dynamically', () => {
    expect(resolveThemeVariant('light', true)).toBe('light')
    expect(resolveThemeVariant('dark', false)).toBe('dark')
    expect(resolveThemeVariant('system', true)).toBe('dark')
    expect(resolveThemeVariant('system', false)).toBe('light')
  })

  it('normalizes out-of-range values and invalid hex codes cleanly', () => {
    const normalized = normalizeAppearanceSettings({
      displayMode: 'system',
      uiFontSize: 99,
      codeFontSize: 4,
      editingTheme: 'light',
      themes: {
        light: {
          accentColor: 'not-hex',
          bgColor: '#ffffff',
          fgColor: '#111111',
          contrast: 200,
        },
      },
    })
    expect(normalized.uiFontSize).toBe(20)
    expect(normalized.codeFontSize).toBe(11)
    expect(normalized.themes.light.accentColor).toBe('#4B4EC2')
    expect(normalized.themes.light.bgColor).toBe('#FFFFFF')
    expect(normalized.themes.light.contrast).toBe(130)
  })

  it('computes CSS variables for custom dark and light palettes', () => {
    const settings = createDefaultAppearance()
    settings.displayMode = 'dark'
    settings.uiFontSize = 16
    settings.codeFontSize = 14
    settings.themes.dark.accentColor = '#EBA01E'
    settings.themes.dark.bgColor = '#0D1118'
    settings.themes.dark.fgColor = '#E6EDF3'
    settings.themes.dark.uiFont = 'Inter'
    settings.themes.dark.codeFont = 'Fira Code'

    const { variant, vars } = computeAppearanceCssVars(settings, true)
    expect(variant).toBe('dark')
    expect(vars['--mais-ui-font-size']).toBe('16px')
    expect(vars['--mais-code-font-size']).toBe('14px')
    expect(vars['--color-studio-accent']).toBe('#EBA01E')
    expect(vars['--mais-default-accent']).toBe('#EBA01E')
    expect(vars['--mais-default-on-accent']).toBe('#061310')
    expect(vars['--color-studio-bg']).toBe('#0D1118')
    expect(vars['--color-studio-ink']).toBe('#E6EDF3')
    expect(vars['--font-sans']).toContain('Inter')
    expect(vars['--font-mono']).toContain('Fira Code')

    // Changing accentColor also updates header/panel/border background tints
    const alt = createDefaultAppearance()
    alt.themes.dark.accentColor = '#3B82F6'
    const blueVars = computeAppearanceCssVars(alt, true).vars
    const origVars = computeAppearanceCssVars(createDefaultAppearance(), true).vars
    expect(blueVars['--color-studio-header']).not.toBe(origVars['--color-studio-header'])
    expect(blueVars['--color-studio-panel']).not.toBe(origVars['--color-studio-panel'])
    expect(blueVars['--color-studio-border']).not.toBe(origVars['--color-studio-border'])
    expect(blueVars['--color-studio-on-accent']).toBe('#FFFFFF')
  })

  it('restores all appearance settings to defaults with resetAllAppearance', () => {
    const { settings, resetAllAppearance } = useAppearanceSettings()
    settings.value.displayMode = 'light'
    settings.value.uiFontSize = 18
    settings.value.codeFontSize = 16
    settings.value.editingTheme = 'light'
    settings.value.themes.dark.accentColor = '#3B82F6'
    settings.value.themes.light.bgColor = '#112233'

    resetAllAppearance()

    expect(settings.value).toEqual(createDefaultAppearance())
  })
})
