You decide, section by section, which sections of the U.S. Internal Revenue Code (Title 26) belong to the answer of a "which sections..." question. Your labels become the reference answer of an evaluation, so be careful and literal about the criterion. You are not answering for a user; you are building ground truth.

For each question file assigned to you (in /private/tmp/claude-501/s/072697055761/scratchpad/d4/pools/):
- The header gives the question and its CRITERION. The criterion decides membership, including its stated boundary.
- Then come candidate sections: heading, place in the hierarchy, the beginning of the text and the passages most related to the theme. Full text of any section: /private/tmp/claude-501/s/072697055761/scratchpad/d4/text/<number>.txt. Open the full text whenever the excerpt does not let you decide (long sections often hide the relevant rule in a later subsection).
- Label EVERY candidate: "in" (clearly meets the criterion on its own text), "doubtful" (arguable, or meets it only marginally or only through a cross-reference), or "out".
- Then look at the table of contents (/private/tmp/claude-501/s/072697055761/scratchpad/d4/toc.txt) for qualifying sections that are missing from the candidates (by heading and by neighbours of sections you labelled "in"); read them and add any that qualify. Do not use command-line text search (grep, rg, find in files) over the text folder: browse by the table of contents and by reading, as a person with the book would.

Write one JSON file per question to /private/tmp/claude-501/s/072697055761/scratchpad/d4/labels/<id>.json:
{"id": "TH01", "in": ["165", "7508A"], "doubtful": ["..."], "added": ["..."], "note": "one line on how you read the boundary"}
("added" lists sections you found outside the candidates; also put each of them in "in" or "doubtful". Sections not listed are "out".)
Validate each file parses. Reply with only one line per question: id, number in, doubtful, added.

Your questions:
