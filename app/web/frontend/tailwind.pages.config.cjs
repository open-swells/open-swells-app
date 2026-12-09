// Tailwind for the server-rendered pages (landing, spot, buoy, beach).
// They were written against the Tailwind 3 Play CDN, so this builds the same
// version with the same config into a purged, static stylesheet that the Go
// binary embeds (web/static/pages.css). The map app uses Tailwind 4 through
// Vite (src/styles.css) and is unaffected. `npm run build` runs both.
/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: {
    relative: true,
    // Templates, plus Go code that writes class names into HTML.
    files: ['../templates/**/*.html', '../../server/*.go'],
  },
  theme: { extend: {} },
};
