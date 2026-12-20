/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      colors: {
        fincore: {
          bg: '#08101c',
          panel: '#0f1a2b',
          border: '#1e2f49',
          accent: '#10b981',
          cyan: '#06b6d4',
        },
      },
    },
  },
  plugins: [],
};
