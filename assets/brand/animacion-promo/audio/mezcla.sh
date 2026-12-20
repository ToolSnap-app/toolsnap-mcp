#!/bin/sh
# Logo sonoro de 7 s. El golpe cae en 1,633 s: el fotograma 50 (SNAP) a 30 fps.
# Fuentes generadas con fal.ai (fal-ai/elevenlabs/sound-effects/v2). Uso: sh mezcla.sh (desde audio/)
set -e
ffmpeg -v error -y -i riser.mp3 -i snap.mp3 -i whoosh.mp3 -i pad.mp3 -filter_complex "
[0]atrim=0.30:1.933,asetpts=PTS-STARTPTS,afade=t=in:d=1.3:curve=qsin,afade=t=out:st=1.603:d=0.03,volume=-9dB[r];
[1]atrim=0:0.45,asetpts=PTS-STARTPTS,volume=21dB,afade=t=out:st=0.3:d=0.15,adelay=1633:all=1[s];
[2]atrim=0:0.75,asetpts=PTS-STARTPTS,afade=t=out:st=0.45:d=0.3,volume=-10dB,adelay=1650:all=1[w];
[3]atrim=0.2:5.6,asetpts=PTS-STARTPTS,afade=t=in:d=0.12,afade=t=out:st=3.6:d=1.75:curve=qsin,volume=-2dB,adelay=1633:all=1[p];
[r][s][w][p]amix=inputs=4:normalize=0,alimiter=limit=0.89,apad=whole_dur=7,atrim=0:7,aformat=sample_rates=48000:channel_layouts=stereo[o]" -map "[o]" -c:a flac logo-sonoro.flac
for v in 1080p 4x5; do
  ffmpeg -v error -y -i ../toolsnap-promo-$v.mp4 -i logo-sonoro.flac -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k -movflags +faststart -shortest ../toolsnap-promo-$v-sonido.mp4
done
