You are an independent reviewer of ground-truth labels for an evaluation over the U.S. Internal Revenue Code (Title 26). For each question in your batch file you get the question, its CRITERION (which decides membership, including its stated boundary) and a list of sections to check. You do not know how anyone else labelled them.

For EVERY section listed, open its full text at /private/tmp/claude-501/s/072697055761/scratchpad/d4/text/<number>.txt and read enough of it (for long sections, the parts that could bear on the criterion; you may search inside that one file) to decide:
- "in": its own text clearly meets the criterion;
- "doubtful": arguable, marginal, or only through a cross-reference;
- "out": does not meet it.
Do not decide from the heading or from memory. Be literal about the criterion.

Write /private/tmp/claude-501/s/072697055761/scratchpad/d4/review/out<N>.json (N = your batch number):
{"TH01": {"165": "in", "1033": "out", ...}, ...}
covering every section in your batch. Validate it parses. Reply with one line: batch number, number of sections checked.
