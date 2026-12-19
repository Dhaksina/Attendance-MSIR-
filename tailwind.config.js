/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        navy: {
          900: '#0a1f3a',
          800: '#0F2D52', // AtomSI UI v2 Primary
          700: '#163F73', // Primary Hover
          600: '#23619f',
        },
        brand: {
          50: '#EFF6FF',
          100: '#DBEAFE',
          200: '#BFDBFE',
          300: '#93C5FD',
          400: '#60A5FA',
          500: '#2563EB', // AtomSI UI v2 Accent
          600: '#1D4ED8',
          700: '#1E40AF',
          800: '#163F73',
          900: '#0F2D52',
        },
        accent: {
          yellow: '#F5C542',
          yellowLight: '#FEF8E7',
          yellowDark: '#92400E',
        },
        surface: {
          bg: '#F6F8FB',
          card: '#FFFFFF',
          sidebar: '#FFFFFF',
          muted: '#F1F5F9',
        },
        content: {
          main: '#0F172A',
          secondary: '#475569',
          muted: '#5B6B7F',
        },
        border: {
          subtle: '#E2E8F0',
          default: '#E2E8F0',
          strong: '#CBD5E1',
          focus: '#2563EB',
        },
        status: {
          present: '#047857',
          presentBg: '#ECFDF5',
          absent: '#B91C1C',
          absentBg: '#FEF2F2',
          late: '#92400E',
          lateBg: '#FFFBEB',
          leave: '#92400E',
          leaveBg: '#FEF9C3',
          holiday: '#334155',
          holidayBg: '#F1F5F9',
          weekend: '#1D4ED8',
          weekendBg: '#EFF6FF',
        }
      },
      fontFamily: {
        sans: ['Plus Jakarta Sans', 'Inter', 'system-ui', '-apple-system', 'sans-serif'],
      },
      boxShadow: {
        'soft-xs': '0 1px 2px 0 rgba(18, 59, 102, 0.04)',
        'soft-sm': '0 2px 8px 0 rgba(18, 59, 102, 0.05)',
        'soft': '0 4px 20px -2px rgba(18, 59, 102, 0.06)',
        'soft-md': '0 8px 30px -4px rgba(18, 59, 102, 0.08)',
        'soft-lg': '0 16px 40px -6px rgba(18, 59, 102, 0.10)',
        'soft-xl': '0 24px 50px -10px rgba(18, 59, 102, 0.12)',
        'glow-blue': '0 0 25px -4px rgba(61, 120, 197, 0.35)',
      },
      borderRadius: {
        'xl': '1rem',
        '2xl': '1.25rem',
        '3xl': '1.5rem',
      }
    },
  },
  plugins: [],
}
