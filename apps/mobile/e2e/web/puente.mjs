// Sirve la app exportada para web y pasa todo lo demás, tal cual, al servidor de prueba (`scripts/entorno-prueba`).
// No contesta nada por su cuenta: lo que un guion comprueba lo contesta el producto.
//   node puente.mjs <carpeta exportada> <puerto propio> <puerto del servidor>
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { extname, join, normalize } from 'node:path';

const [raiz, puerto, destino] = process.argv.slice(2);
if (!destino) {
  console.error('uso: puente.mjs <carpeta exportada> <puerto> <puerto del servidor>');
  process.exit(2);
}

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Dos cosas que Maestro necesita en web y que en Android no pasan:
//  - arma el `id` con `id` > `aria-label` > `data-testid`: sin copiarlo, todo botón con etiqueta accesible pierde su testID;
//  - el degradado de los campos queda encima del <input> y se come el toque.
const PARA_MAESTRO = `<style>input,textarea{position:relative;z-index:1}</style><script>
const copiar=n=>{if(n.nodeType!==1)return;for(const e of [n,...n.querySelectorAll('[data-testid]')]){const t=e.getAttribute('data-testid');if(t&&e.id!==t)e.id=t}};
new MutationObserver(m=>m.forEach(x=>x.type==='attributes'?copiar(x.target):x.addedNodes.forEach(copiar))).observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['data-testid']})
</script>`;

createServer((req, res) => {
  const ruta = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const archivo = join(raiz, normalize(ruta === '/' ? '/index.html' : ruta));
  if (req.method === 'GET' && existsSync(archivo) && statSync(archivo).isFile()) {
    console.log(`app ${req.method} ${req.url}`);
    res.setHeader('content-type', TIPOS[extname(archivo)] ?? 'application/octet-stream');
    res.end(archivo.endsWith('index.html') ? readFileSync(archivo, 'utf8').replace('<head>', `<head>${PARA_MAESTRO}`) : readFileSync(archivo));
    return;
  }
  const hacia = request({ host: '127.0.0.1', port: destino, method: req.method, path: req.url, headers: req.headers }, (r) => {
    console.log(`servidor ${req.method} ${req.url} ${r.statusCode}`);
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  hacia.on('error', (e) => {
    console.log(`servidor ${req.method} ${req.url} sin respuesta: ${e.code}`);
    res.destroy();
  });
  req.pipe(hacia);
}).listen(Number(puerto), '127.0.0.1');
