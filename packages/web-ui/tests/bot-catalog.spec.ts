import { describe, expect, it } from 'vitest'
import {
  BOT_COLOR_PRESETS,
  BOT_SHAPES,
  botAccentStyle,
  botStatusDotStyle,
  nodeAvatarBoxStyle,
  nodeSwatchCss,
  resolveBotColor,
  resolveBotShape,
  serverThemeStyle,
} from '../src/utils/botCatalog.js'

describe('botCatalog server shapes and colors', () => {
  it('provides the default bot plus 20 DS-Bot silhouettes with eyes', () => {
    expect(BOT_SHAPES).toHaveLength(21)
    expect(BOT_SHAPES[0]).toEqual({ id: 'bot', label: '默认机器人' })
    for (const shape of BOT_SHAPES.slice(1)) {
      expect(shape.body).toBeTruthy()
      expect(shape.eyes).toHaveLength(2)
      expect(shape.label.length).toBeGreaterThan(0)
    }
    expect(resolveBotShape('whale').label).toBe('鲸鱼')
    expect(resolveBotShape('unknown-shape').id).toBe('bot')
  })

  it('resolves preset inks, aurora gradient, custom hex colors, and avatar box styles', () => {
    expect(BOT_COLOR_PRESETS[0]?.id).toBe('')
    expect(resolveBotColor(undefined)).toEqual({ id: '', label: '默认主题' })
    expect(resolveBotColor('deepseek')).toEqual({ id: 'deepseek', label: '探索蓝', hex: '#4D6BFE', gradientStops: undefined })
    expect(resolveBotColor('aurora').gradientStops).toHaveLength(3)
    expect(resolveBotColor('#ff8a2e')).toEqual({ id: '#FF8A2E', label: '#FF8A2E', hex: '#FF8A2E' })
    expect(resolveBotColor('not-a-color').id).toBe('')

    expect(nodeAvatarBoxStyle(undefined)).toBeUndefined()
    expect(nodeAvatarBoxStyle('#4D6BFE')).toEqual({
      backgroundColor: 'rgba(77, 107, 254, 0.14)',
      borderColor: 'rgba(77, 107, 254, 0.34)',
      color: '#4D6BFE',
    })
    expect(nodeSwatchCss(BOT_COLOR_PRESETS.find(c => c.id === 'aurora')!)).toContain('linear-gradient')
    expect(botStatusDotStyle(undefined)).toBeUndefined()
    expect(botStatusDotStyle('green')).toEqual({ backgroundColor: '#10B981' })
    expect(botStatusDotStyle('#ff8a2e')).toEqual({ backgroundColor: '#FF8A2E' })
    expect(botStatusDotStyle('aurora')?.background).toContain('linear-gradient')
    expect(botAccentStyle(undefined)).toBeUndefined()
    expect(botAccentStyle('green')).toEqual({ '--bt-accent': '#10B981' })
    expect(botAccentStyle('#ff8a2e')).toEqual({ '--bt-accent': '#FF8A2E' })
    expect(botAccentStyle('aurora')).toEqual({ '--bt-accent': '#00B8D4' })
    expect(serverThemeStyle('green')).toEqual({
      '--bt-accent': '#10B981',
      '--color-studio-accent': '#10B981',
      '--color-studio-accent-soft': 'rgba(16, 185, 129, 0.16)',
      '--studio-aura-1': 'rgba(16, 185, 129, 0.18)',
      '--studio-aura-2': 'rgba(16, 185, 129, 0.12)',
    })
  })
})
