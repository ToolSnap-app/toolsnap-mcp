# Animación promocional (Baku)

Vídeo de marca de 7 s (1920x1080, 30 fps, H.264, sin audio) para promoción y redes, hecho con [Baku](https://anoma.ly) (Blender 5.3 sin interfaz) a partir del logo y la portada originales.

- `toolsnap-promo-1080p.mp4`: 16:9 (1920x1080), sin audio.
- `toolsnap-promo-4x5.mp4`: 4:5 (1080x1350), sin audio. Misma pieza recompuesta: cinco líneas, lema en dos renglones.
- `toolsnap-promo-1080p-sonido.mp4`, `toolsnap-promo-4x5-sonido.mp4`: los mismos con el logo sonoro (AAC, unos -15 LUFS).
- `toolsnap-promo-snap.png`, `toolsnap-promo-final.png`: fotogramas 53 y 210 del 16:9.
- `escena.js`: la escena completa (210 fotogramas, el cierre de los corchetes es `SNAP = 50`). `params.format` elige `16x9` (por defecto) o `4x5`.
- `tex/`: `logo.png` es `../logo-transparent.png` sin tocar; los iconos son recortes de `../x-banner.jpg`.
- `audio/`: cuatro sonidos generados con fal.ai (subida, golpe, barrido y nota sostenida), la mezcla `logo-sonoro.flac` y `mezcla.sh`, que la rehace y la monta en los dos vídeos. El golpe cae en 1,633 s, el fotograma del cierre.

## Volver a renderizar

Las fuentes no están en el repo. Copia `Inter_28pt-Bold.ttf` e `Inter_28pt-Medium.ttf` a `fonts/` dentro de esta carpeta y, desde aquí (quita `format` para el 16:9):

```bash
ba --session tsnap script escena.js --root "$PWD" --params "{\"root\":\"$PWD\",\"format\":\"4x5\"}"
```

```bash
ba --session tsnap render.sequence --json '{"out_dir":"frames","frame_start":1,"frame_end":210,"encode_mp4":"frames/toolsnap-promo.mp4","bloom":{"threshold":1,"size":7,"strength":0.5}}'
```

```bash
ba --session tsnap session.shutdown
```
