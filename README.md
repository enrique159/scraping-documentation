# Exportador de documentación a Markdown

Herramienta de Node.js para convertir una guía web con menú lateral jerárquico en archivos Markdown. Es útil para preparar un conjunto de fuentes para NotebookLM.

## Instalación

Requiere Node.js 20 o superior.

```bash
npm install
npx playwright install chromium
```

## Uso

```bash
npm run scrape -- --url https://docs.ejemplo.com/guia --output guia-exportada
```

El programa abre y expande los acordeones del menú lateral, recoge sus enlaces internos y visita cada página. Para cada página crea un `.md`; además crea:

- `README.md`: índice con los enlaces a todos los Markdown.
- `manifest.json`: catálogo con título, URL original y ruta local de cada página.

Antes de usarlo, verifica que tienes autorización para descargar el sitio y respeta sus condiciones de uso. Por defecto se consulta `robots.txt`, se excluyen las rutas no permitidas y hay una pausa breve entre solicitudes.

## Ajustar selectores

Cada sitio estructura su HTML de forma distinta. La detección automática intenta localizar `aside nav`, `nav`, `article` y `main`. Si el resultado no es correcto, inspecciona el sitio y pasa selectores CSS explícitos:

```bash
npm run scrape -- \
  --url https://docs.ejemplo.com/guia \
  --nav '.sidebar-navigation' \
  --content '.documentation-content' \
  --output guia-exportada
```

Opciones prácticas:

```bash
# Limitar la prueba inicial a 10 páginas
npm run scrape -- --url https://docs.ejemplo.com/guia --max-pages 10

# Incrementar la pausa entre páginas a un segundo
npm run scrape -- --url https://docs.ejemplo.com/guia --delay 1000

# Continuar dentro de una salida ya existente
npm run scrape -- --url https://docs.ejemplo.com/guia --keep-output
```

## Cargarlo en NotebookLM

Cuando termine, sube los archivos `.md` de la carpeta de salida como fuentes. El índice `README.md` ayuda a preservar la estructura de la guía y `manifest.json` sirve para auditar de qué URL proviene cada archivo.

Si el sitio requiere inicio de sesión, usa una API oficial o solicita una exportación al propietario: este programa no intenta eludir autenticación, controles de acceso ni límites del sitio.
