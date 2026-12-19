import colors from 'tailwindcss/colors';

// Runtime palette channels retain Tailwind's exact defaults for existing themes.
const themedScale = (name, scale) => Object.fromEntries(Object.entries(scale).map(([step, hex]) => {
  const rgb = hex.match(/[a-f0-9]{2}/gi).map(channel => parseInt(channel, 16)).join(' ');
  return [step, `rgb(var(--${name}-${step}, ${rgb}) / <alpha-value>)`];
}));

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        slate: themedScale('neutral', colors.slate),
        background: 'var(--bg-main)',
        surface: 'var(--bg-surface)',
        'surface-elevated': 'var(--bg-surface-elevated)',
        'surface-hover': 'var(--bg-surface-hover)',
        border: 'var(--border-color)',
        'border-focus': 'var(--border-focus)',
        brand: themedScale('brand', colors.blue),
        'primary-end': themedScale('brand', colors.indigo),
        'primary-violet': themedScale('brand', colors.violet),
        accent: {
          purple: '#8b5cf6',
          cyan: '#06b6d4',
          emerald: '#10b981',
          amber: '#f59e0b',
          rose: '#f43f5e'
        },
        // Theme-aware Gallery Design Tokens (RGB channels synced with app themes in index.css; Dark Slate defaults)
        'stitch-primary': 'rgb(var(--stitch-primary, 37 99 235) / <alpha-value>)',
        'stitch-on-primary': 'rgb(var(--stitch-on-primary, 255 255 255) / <alpha-value>)',
        'stitch-primary-container': 'rgb(var(--stitch-primary-container, 29 78 216) / <alpha-value>)',
        'stitch-on-primary-container': 'rgb(var(--stitch-on-primary-container, 147 197 253) / <alpha-value>)',
        'stitch-secondary': 'rgb(var(--stitch-secondary, 244 63 94) / <alpha-value>)',
        'stitch-on-secondary': 'rgb(var(--stitch-on-secondary, 255 255 255) / <alpha-value>)',
        'stitch-secondary-container': 'rgb(var(--stitch-secondary-container, 76 17 36) / <alpha-value>)',
        'stitch-on-secondary-container': 'rgb(var(--stitch-on-secondary-container, 254 205 211) / <alpha-value>)',
        'stitch-tertiary': 'rgb(var(--stitch-tertiary, 245 158 11) / <alpha-value>)',
        'stitch-on-tertiary': 'rgb(var(--stitch-on-tertiary, 31 22 0) / <alpha-value>)',
        'stitch-tertiary-container': 'rgb(var(--stitch-tertiary-container, 61 43 8) / <alpha-value>)',
        'stitch-on-tertiary-container': 'rgb(var(--stitch-on-tertiary-container, 254 243 199) / <alpha-value>)',
        'stitch-success': 'rgb(var(--stitch-success, 34 197 94) / <alpha-value>)',
        'stitch-success-container': 'rgb(var(--stitch-success-container, 13 46 26) / <alpha-value>)',
        'stitch-on-success-container': 'rgb(var(--stitch-on-success-container, 134 239 172) / <alpha-value>)',
        'stitch-error': 'rgb(var(--stitch-error, 239 68 68) / <alpha-value>)',
        'stitch-error-container': 'rgb(var(--stitch-error-container, 59 18 25) / <alpha-value>)',
        'stitch-on-error-container': 'rgb(var(--stitch-on-error-container, 252 165 165) / <alpha-value>)',
        'stitch-background': 'rgb(var(--stitch-background, 11 15 25) / <alpha-value>)',
        'stitch-on-background': 'rgb(var(--stitch-on-background, 248 250 252) / <alpha-value>)',
        'stitch-surface': 'rgb(var(--stitch-surface, 11 15 25) / <alpha-value>)',
        'stitch-surface-lowest': 'rgb(var(--stitch-surface-lowest, 9 13 22) / <alpha-value>)',
        'stitch-surface-low': 'rgb(var(--stitch-surface-low, 17 24 39) / <alpha-value>)',
        'stitch-surface-container': 'rgb(var(--stitch-surface-container, 22 32 50) / <alpha-value>)',
        'stitch-surface-high': 'rgb(var(--stitch-surface-high, 30 41 59) / <alpha-value>)',
        'stitch-surface-highest': 'rgb(var(--stitch-surface-highest, 41 55 76) / <alpha-value>)',
        'stitch-on-surface': 'rgb(var(--stitch-on-surface, 248 250 252) / <alpha-value>)',
        'stitch-on-surface-variant': 'rgb(var(--stitch-on-surface-variant, 148 163 184) / <alpha-value>)',
        'stitch-outline': 'rgb(var(--stitch-outline, 100 116 139) / <alpha-value>)',
        'stitch-outline-variant': 'rgb(var(--stitch-outline-variant, 39 53 73) / <alpha-value>)',
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', 'Inter', '-apple-system', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'monospace'],
        headline: ['"Sora"', '"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
        title: ['"Radio Canada Big"', '"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
        body: ['"Radio Canada Big"', '"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
        label: ['"Radio Canada Big"', '"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
        'stitch-mono': ['"Space Mono"', '"JetBrains Mono"', 'monospace'],
      },
      fontSize: {
        'stitch-headline-md': ['22px', { lineHeight: '28px', letterSpacing: '-0.3px', fontWeight: '700' }],
        'stitch-title-lg': ['18px', { lineHeight: '24px', letterSpacing: '-0.1px', fontWeight: '600' }],
        'stitch-title-md': ['16px', { lineHeight: '22px', letterSpacing: '0px', fontWeight: '600' }],
        'stitch-title-sm': ['14px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '600' }],
        'stitch-body-md': ['14px', { lineHeight: '20px', letterSpacing: '0px', fontWeight: '400' }],
        'stitch-body-sm': ['12px', { lineHeight: '16px', letterSpacing: '0.1px', fontWeight: '400' }],
        'stitch-label-lg': ['14px', { lineHeight: '18px', letterSpacing: '0.1px', fontWeight: '600' }],
        'stitch-label-md': ['12px', { lineHeight: '16px', letterSpacing: '0.15px', fontWeight: '600' }],
        'stitch-label-sm': ['11px', { lineHeight: '14px', letterSpacing: '0.2px', fontWeight: '600' }],
        'stitch-mono-sm': ['12px', { lineHeight: '16px', letterSpacing: '0px', fontWeight: '700' }],
        'stitch-mono-xs': ['11px', { lineHeight: '14px', letterSpacing: '0.2px', fontWeight: '700' }],
      },
      boxShadow: {
        'glow-brand': '0 0 25px -5px rgb(var(--brand-500, 59 130 246) / 0.35)',
        'glow-emerald': '0 0 25px -5px rgba(16, 185, 129, 0.35)',
        'glow-accent': '0 0 25px -5px rgba(139, 92, 246, 0.35)',
        'card-elevated': '0 8px 30px rgba(0, 0, 0, 0.4)',
      },
      animation: {
        'pulse-slow': 'pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite',
        'shimmer': 'shimmer 2s infinite linear',
        'float': 'float 6s ease-in-out infinite',
      },
      keyframes: {
        shimmer: {
          '0%': { transform: 'translateX(-100%)' },
          '100%': { transform: 'translateX(100%)' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-6px)' },
        }
      }
    },
  },
  plugins: [],
}
