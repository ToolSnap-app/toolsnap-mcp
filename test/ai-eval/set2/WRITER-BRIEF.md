# Encargo: escribir un conjunto de evaluación sobre documentos públicos

Vas a escribir preguntas de evaluación para sistemas que contestan sobre un documento largo. Solo puedes usar el texto de los documentos que se te indican. No explores ningún otro directorio ni fichero, no leas código, no busques en internet. Quien evalúe no sabrá cuál es el sistema ni sus parámetros, y tú tampoco: escribe las preguntas como las haría una persona real que ha leído el documento.

## Documentos

Cada documento es un fichero de texto con marcadores `=== page N ===` (N es el número de página que debes usar como respuesta; es el índice físico, no el número impreso). Léelo entero, con `Read` por tramos si hace falta.

## Qué escribir por documento (cupos exactos, se comprueban)

Tres tipos de caso. Salida: un fichero JSON por documento, con tres listas, así:

```json
{
  "doc": "<id>",
  "find": [ {"id":"<id>-f01","q":"...","pages":[12],"key":"frase literal corta del documento que prueba la respuesta","lang":"en","no_answer":false} ],
  "ask":  [ {"id":"<id>-a01","q":"...","answer":"respuesta correcta en una frase","must":["regex1","regex2"],"pages":[12],"key":"...","lang":"en","no_answer":false} ],
  "extract": [ {"id":"<id>-x01","schema":{"campo":"string","otro":{"type":"number","description":"..."}},"gold":{"campo":"valor","otro":3},"alts":{"campo":["variante aceptada 1","variante 2"]},"note":"..."} ]
}
```

Reglas de cada tipo:

- **find** (`doc_find`): una consulta en lenguaje natural, de una persona que busca *en qué páginas se habla de algo*. `pages` = TODAS las páginas donde el documento afirma lo que se pregunta (comprueba con grep sobre el fichero que no hay otra página que también lo diga; si hay varias, ponlas todas). No copies la frase del documento: parafrasea con otras palabras. Incluye consultas de dificultad variada (fácil con vocabulario compartido, difícil con vocabulario distinto, y de varias ideas).
- **ask** (`doc_ask`): una pregunta cuya respuesta cabe en una o dos frases y está en el documento. `answer` es la respuesta correcta. `must` = lista de expresiones regulares (sin delimitadores, se aplican sin distinguir mayúsculas) que TODAS deben aparecer en una respuesta correcta; sé generoso con las variantes (cifras en número y en letra, singular/plural, sinónimos obvios) para no marcar mal una respuesta buena; 1 a 3 expresiones. `pages` = páginas donde está la respuesta.
- **extract** (`doc_extract`): un esquema plano de 3 a 6 campos que se rellenan con datos que el documento da una sola vez de forma clara. Tipos: `string`, `number`, `boolean`, `date` (añade `?` al tipo si el campo puede faltar, p. ej. `"string?"`). Un campo puede ser un objeto `{"type":..., "description":...}`. `gold` da el valor esperado de cada campo; si un campo no está en el documento, `null`. Para los `string`, prefiere valores cortos y canónicos (nombre, término, cifra con unidad) y da en `alts` las variantes aceptables. Mezcla: en cada caso, al menos un campo `number` o `boolean`; en dos casos del total, un campo que NO está en el documento (gold `null`). Los números van sin símbolos ni separadores de miles.
- **Sin respuesta en el documento** (`no_answer: true`): un caso `find` y un caso `ask` por documento cuya pregunta suena razonable y relacionada con el tema del documento, pero cuya respuesta NO aparece en ningún sitio (comprueba con grep varias palabras clave). Para ellos `pages: []`, en ask `answer: null` y `must: []`. No hagas trampas absurdas (preguntar por cocina en un documento técnico): que sea algo plausible que el documento podría haber dicho y no dice.
- **Idioma:** `lang` es el idioma de la pregunta (`en` o `es`). Para los documentos en inglés todas las preguntas van en inglés. Para el de castellano, se indica abajo.
- No uses números de página impresos, ni "la sección 3.2" en la pregunta: pregunta por el contenido. No repitas la misma respuesta en dos preguntas. Reparte las preguntas por todo el documento (principio, medio y final), no solo por el índice o el resumen.
- Antes de terminar, verifica cada caso con grep contra el texto y comprueba los cupos. El JSON debe ser válido (sin comentarios ni comas finales).

## Cupos por documento

(La sección de cupos quedó vacía en el fichero; cada subagente recibió sus cupos en el mensaje de encargo:
airmf 10 find/7 ask/3 extract; attention 10/6/3; sp80063b 10/7/4; bitcoin 10/6/3; rfc6455 10/7/4; constitucion 10/7/3,
con 1 find y 1 ask sin respuesta por documento, y en constitucion 7 find y 5 ask en castellano y el resto en inglés.
Cada subagente solo vio el texto de sus documentos, sin el código ni los umbrales del sistema.)
