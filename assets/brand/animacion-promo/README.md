# Animación promocional (Baku)

Vídeo de marca de 7 s (1920x1080, 30 fps, H.264, sin audio) para promoción y redes, hecho con [Baku](https://anoma.ly) (Blender 5.3 sin interfaz) a partir del logo y la portada originales.

- `toolsnap-promo-1080p.mp4`: el vídeo.
- `toolsnap-promo-snap.png`, `toolsnap-promo-final.png`: fotogramas 53 y 210.
- `escena.js`: la escena completa (210 fotogramas, el cierre de los corchetes es `SNAP = 50`).
- `tex/`: `logo.png` es `../logo-transparent.png` sin tocar; los iconos son recortes de `../x-banner.jpg`.

## Volver a renderizar

Las fuentes no están en el repo. Copia `Inter_28pt-Bold.ttf` e `Inter_28pt-Medium.ttf` a `fonts/` dentro de esta carpeta y, desde aquí:

```bash
ba --session tsnap script escena.js --root "$PWD" --params "{\"root\":\"$PWD\"}"
```

```bash
ba --session tsnap render.sequence --json '{"out_dir":"frames","frame_start":1,"frame_end":210,"encode_mp4":true,"bloom":{"threshold":1,"size":7,"strength":0.5}}'
```

```bash
ba --session tsnap session.shutdown
```
