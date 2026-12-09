import { ref, watch } from 'vue'

export type DisplayMode = 'light' | 'dark' | 'system'
export type ThemeVariant = 'light' | 'dark'

export interface ThemePalette {
  accentColor: string
  bgColor: string
  fgColor: string
  uiFont: string
  codeFont: string
  contrast: number
}

export interface AppearanceSettings {
  displayMode: DisplayMode
  uiFontSize: number
  codeFontSize: number
  editingTheme: ThemeVariant
  themes: {
    light: ThemePalette
    dark: ThemePalette
  }
}

export const UI_FONT_OPTIONS: ReadonlyArray<{ readonly label: string; readonly value: string; readonly stack: string }> = [
  { label: 'DM Sans', value: 'DM Sans', stack: '"DM Sans", "Inter", -apple-system, BlinkMacSystemFont, sans-serif' },
  { label: 'Inter', value: 'Inter', stack: '"Inter", "DM Sans", -apple-system, BlinkMacSystemFont, sans-serif' },
  { label: 'System UI', value: 'System UI', stack: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  { label: 'PingFang SC', value: 'PingFang SC', stack: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif' },
]

export const CODE_FONT_OPTIONS: ReadonlyArray<{ readonly label: string; readonly value: string; readonly stack: string }> = [
  { label: 'JetBrains Mono', value: 'JetBrains Mono', stack: '"JetBrains Mono", ui-monospace, SFMono-Regular, monospace' },
  { label: 'SF Mono', value: 'SF Mono', stack: '"SF Mono", Menlo, Monaco, Consolas, monospace' },
  { label: 'Fira Code', value: 'Fira Code', stack: '"Fira Code", "JetBrains Mono", ui-monospace, monospace' },
  { label: 'System Monospace', value: 'System Monospace', stack: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
]

export const DEFAULT_TYPOGRAPHY = {
  uiFontSize: 15,
  codeFontSize: 13,
} as const

export const DEFAULT_LIGHT_PALETTE: Readonly<ThemePalette> = {
  accentColor: '#4B4EC2',
  bgColor: '#F8F9FA',
  fgColor: '#202124',
  uiFont: 'DM Sans',
  codeFont: 'JetBrains Mono',
  contrast: 100,
}

export const DEFAULT_DARK_PALETTE: Readonly<ThemePalette> = {
  accentColor: '#6567CE',
  bgColor: '#0F0F0F',
  fgColor: '#EFF1F2',
  uiFont: 'DM Sans',
  codeFont: 'JetBrains Mono',
  contrast: 100,
}

export function createDefaultAppearance(): AppearanceSettings {
  return {
    displayMode: 'dark',
    uiFontSize: DEFAULT_TYPOGRAPHY.uiFontSize,
    codeFontSize: DEFAULT_TYPOGRAPHY.codeFontSize,
    editingTheme: 'dark',
    themes: {
      light: { ...DEFAULT_LIGHT_PALETTE },
      dark: { ...DEFAULT_DARK_PALETTE },
    },
  }
}

const STORAGE_KEY = 'mais_appearance_settings'

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function normalizeHex(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim().toUpperCase()
  return /^#[0-9A-F]{6}$/.test(trimmed) ? trimmed : fallback
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = normalizeHex(hex, '#000000').slice(1)
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

function mixHex(aHex: string, bHex: string, ratio: number): string {
  const t = clamp(ratio, 0, 1)
  const [ar, ag, ab] = parseHexRgb(aHex)
  const [br, bg, bb] = parseHexRgb(bHex)
  const toHex = (v: number) => Math.round(v).toString(16).padStart(2, '0').toUpperCase()
  return `#${toHex(ar + (br - ar) * t)}${toHex(ag + (bg - ag) * t)}${toHex(ab + (bb - ab) * t)}`
}

function rgbaHex(hex: string, alpha: number): string {
  const [r, g, b] = parseHexRgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1).toFixed(3)})`
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function normalizePalette(raw: unknown, defaults: Readonly<ThemePalette>): ThemePalette {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<ThemePalette>
  const uiFontValid = UI_FONT_OPTIONS.some(o => o.value === p.uiFont)
  const codeFontValid = CODE_FONT_OPTIONS.some(o => o.value === p.codeFont)
  return {
    accentColor: normalizeHex(p.accentColor, defaults.accentColor),
    bgColor: normalizeHex(p.bgColor, defaults.bgColor),
    fgColor: normalizeHex(p.fgColor, defaults.fgColor),
    uiFont: uiFontValid && p.uiFont ? p.uiFont : defaults.uiFont,
    codeFont: codeFontValid && p.codeFont ? p.codeFont : defaults.codeFont,
    contrast: typeof p.contrast === 'number' && Number.isFinite(p.contrast)
      ? clamp(Math.round(p.contrast), 75, 130)
      : defaults.contrast,
  }
}

export function normalizeAppearanceSettings(raw: unknown): AppearanceSettings {
  const defaults = createDefaultAppearance()
  if (!raw || typeof raw !== 'object') return defaults
  const obj = raw as Partial<AppearanceSettings>
  const displayMode: DisplayMode = obj.displayMode === 'light' || obj.displayMode === 'dark' || obj.displayMode === 'system'
    ? obj.displayMode
    : defaults.displayMode
  const editingTheme: ThemeVariant = obj.editingTheme === 'light' || obj.editingTheme === 'dark'
    ? obj.editingTheme
    : (displayMode === 'light' ? 'light' : defaults.editingTheme)
  return {
    displayMode,
    uiFontSize: typeof obj.uiFontSize === 'number' && Number.isFinite(obj.uiFontSize)
      ? clamp(Math.round(obj.uiFontSize), 12, 20)
      : defaults.uiFontSize,
    codeFontSize: typeof obj.codeFontSize === 'number' && Number.isFinite(obj.codeFontSize)
      ? clamp(Math.round(obj.codeFontSize), 11, 18)
      : defaults.codeFontSize,
    editingTheme,
    themes: {
      light: normalizePalette(obj.themes?.light, DEFAULT_LIGHT_PALETTE),
      dark: normalizePalette(obj.themes?.dark, DEFAULT_DARK_PALETTE),
    },
  }
}

export function resolveThemeVariant(displayMode: DisplayMode, prefersDark: boolean): ThemeVariant {
  if (displayMode === 'light') return 'light'
  if (displayMode === 'dark') return 'dark'
  return prefersDark ? 'dark' : 'light'
}

export function computeAppearanceCssVars(
  settings: AppearanceSettings,
  prefersDark: boolean,
): { readonly variant: ThemeVariant; readonly vars: Record<string, string> } {
  const variant = resolveThemeVariant(settings.displayMode, prefersDark)
  const palette = settings.themes[variant]
  const isDark = variant === 'dark'
  const contrastFactor = clamp(palette.contrast / 100, 0.75, 1.3)

  const uiStack = UI_FONT_OPTIONS.find(f => f.value === palette.uiFont)?.stack ?? UI_FONT_OPTIONS[0]!.stack
  const codeStack = CODE_FONT_OPTIONS.find(f => f.value === palette.codeFont)?.stack ?? CODE_FONT_OPTIONS[0]!.stack

  // Mix accentColor into panel, header, and border surfaces so changing accent updates the whole shell
  const panelTinted = mixHex(
    palette.bgColor,
    palette.accentColor,
    clamp((isDark ? 0.055 : 0.045) * contrastFactor, 0.03, 0.16),
  )
  const panelHex = isDark
    ? mixHex(panelTinted, palette.fgColor, 0.025 * contrastFactor)
    : mixHex(panelTinted, '#FFFFFF', 0.72)
  const panelHoverHex = isDark
    ? mixHex(mixHex(palette.bgColor, palette.accentColor, 0.095 * contrastFactor), palette.fgColor, 0.055 * contrastFactor)
    : mixHex(panelTinted, '#FFFFFF', 0.88)
  const headerHex = isDark
    ? mixHex(mixHex(palette.bgColor, palette.accentColor, clamp(0.085 * contrastFactor, 0.05, 0.22)), palette.fgColor, 0.015 * contrastFactor)
    : mixHex(mixHex(palette.bgColor, palette.accentColor, clamp(0.075 * contrastFactor, 0.04, 0.18)), '#FFFFFF', 0.64)
  const borderHex = mixHex(
    mixHex(palette.bgColor, palette.accentColor, 0.09),
    palette.fgColor,
    clamp((isDark ? 0.08 : 0.11) * contrastFactor, 0.05, 0.34),
  )
  const mutedHex = mixHex(
    palette.bgColor,
    palette.fgColor,
    clamp((isDark ? 0.62 : 0.58) * contrastFactor, 0.42, 0.88),
  )
  const codeBg = isDark
    ? rgbaHex(palette.bgColor, 0.88)
    : rgbaHex(mixHex(palette.bgColor, palette.fgColor, 0.05), 0.92)
  const codeInlineText = isDark
    ? mixHex(palette.accentColor, '#FFFFFF', 0.30)
    : mixHex(palette.accentColor, '#000000', 0.25)
  const onAccentHex = relativeLuminance(palette.accentColor) > 0.36 ? '#061310' : '#FFFFFF'

  return {
    variant,
    vars: {
      '--mais-ui-font-size': `${settings.uiFontSize}px`,
      '--mais-code-font-size': `${settings.codeFontSize}px`,
      '--font-sans': uiStack,
      '--font-mono': codeStack,
      '--color-studio-bg': palette.bgColor,
      '--color-studio-panel': panelHex,
      '--color-studio-header': headerHex,
      '--color-studio-border': borderHex,
      '--color-studio-ink': palette.fgColor,
      '--color-studio-muted': mutedHex,
      '--color-studio-accent': palette.accentColor,
      '--color-studio-on-accent': onAccentHex,
      '--mais-default-accent': palette.accentColor,
      '--mais-default-on-accent': onAccentHex,
      '--color-studio-accent-soft': rgbaHex(palette.accentColor, isDark ? 0.16 : 0.14),
      '--studio-dot-color': rgbaHex(palette.fgColor, clamp((isDark ? 0.16 : 0.11) * contrastFactor, 0.06, 0.32)),
      '--studio-aura-1': rgbaHex(palette.accentColor, isDark ? 0.18 : 0.12),
      '--studio-aura-2': rgbaHex(mixHex(palette.accentColor, isDark ? '#FFFFFF' : palette.bgColor, 0.25), isDark ? 0.14 : 0.08),
      '--studio-glass-bg': `linear-gradient(145deg, ${rgbaHex(panelHex, isDark ? 0.82 : 0.90)}, ${rgbaHex(palette.bgColor, isDark ? 0.62 : 0.78)})`,
      '--studio-glass-hover-bg': `linear-gradient(145deg, ${rgbaHex(panelHoverHex, isDark ? 0.88 : 0.96)}, ${rgbaHex(panelHex, isDark ? 0.76 : 0.86)})`,
      '--studio-glass-border': rgbaHex(palette.fgColor, clamp((isDark ? 0.14 : 0.12) * contrastFactor, 0.08, 0.36)),
      '--studio-glass-shadow': isDark
        ? `inset 0 1px 0 ${rgbaHex(palette.fgColor, 0.14)}, 0 10px 28px rgba(0, 0, 0, 0.35)`
        : `inset 0 1px 0 rgba(255, 255, 255, 0.75), 0 8px 24px rgba(15, 23, 42, 0.08)`,
      '--studio-code-bg': codeBg,
      '--studio-code-inline-bg': rgbaHex(palette.accentColor, isDark ? 0.12 : 0.10),
      '--studio-code-inline-text': codeInlineText,
      '--studio-scroll-thumb': rgbaHex(mutedHex, 0.28),
      '--studio-scroll-thumb-hover': rgbaHex(palette.accentColor, 0.45),
    },
  }
}

export function loadAppearanceSettings(): AppearanceSettings {
  if (typeof localStorage === 'undefined') return createDefaultAppearance()
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return createDefaultAppearance()
    return normalizeAppearanceSettings(JSON.parse(raw))
  } catch {
    return createDefaultAppearance()
  }
}

export function saveAppearanceSettings(settings: AppearanceSettings): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // Ignore storage quota errors
  }
}

export function applyAppearanceToDocument(settings: AppearanceSettings): void {
  if (typeof document === 'undefined') return
  const prefersDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : true
  const { variant, vars } = computeAppearanceCssVars(settings, prefersDark)
  const root = document.documentElement
  root.dataset['theme'] = variant
  root.style.colorScheme = variant
  for (const [key, val] of Object.entries(vars)) {
    root.style.setProperty(key, val)
  }
}

const sharedAppearance = ref<AppearanceSettings>(loadAppearanceSettings())
let initialized = false

export function initAppearance(): void {
  if (initialized) return
  initialized = true
  applyAppearanceToDocument(sharedAppearance.value)

  watch(
    sharedAppearance,
    (next) => {
      saveAppearanceSettings(next)
      applyAppearanceToDocument(next)
    },
    { deep: true },
  )

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', () => {
      if (sharedAppearance.value.displayMode === 'system') {
        applyAppearanceToDocument(sharedAppearance.value)
      }
    })
  }
}

export function useAppearanceSettings() {
  initAppearance()
  return {
    settings: sharedAppearance,
    resetTypography(): void {
      sharedAppearance.value.uiFontSize = DEFAULT_TYPOGRAPHY.uiFontSize
      sharedAppearance.value.codeFontSize = DEFAULT_TYPOGRAPHY.codeFontSize
    },
    resetEditingTheme(): void {
      const target = sharedAppearance.value.editingTheme
      sharedAppearance.value.themes[target] = target === 'light'
        ? { ...DEFAULT_LIGHT_PALETTE }
        : { ...DEFAULT_DARK_PALETTE }
    },
    resetAllAppearance(): void {
      sharedAppearance.value = createDefaultAppearance()
    },
  }
}
