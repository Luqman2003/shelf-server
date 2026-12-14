// Shelf — words nobody in a group can post.
//
// The App Store asks an app where people write to each other for a way
// to keep objectionable words from being posted. This is that, and only
// the worst of it: friends swearing about a cliffhanger is not what it
// is for, and anything short of this is for reporting or blocking.
//
// So a word is listed only if it is hardly ever anything else. A chink
// in the armour, a Maine coon and a British fag are all in novels, and a
// filter that trips on them teaches people to fight it.

// In ROT13, so that reading this file, or finding it in a search, does
// not mean reading the list.
const LISTED = [
  "avttre", "avttn", "snttbg", "xvxr", "tbbx",
  "jrgonpx", "enturnq", "gbjryurnq", "furznyr", "xlf",
  "xvyy lbhefrys", "xvyy hefrys", "puvyq cbea", "puvyqcbea", "xvqqvr cbea",
];

const rot13 = (text) =>
  text.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));

const LETTER_FOR = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", "@": "a", $: "s", "!": "i" };

/// The words of `text` as someone means them to be read: no accents, no
/// digits standing in for letters, no letters spelled out one by one.
/// A letter held down is read as `stretched` says, once or twice.
function wordsOf(text, stretched = "$1$1") {
  const plain = String(text)
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .toLowerCase();
  const words = [];
  let spelled = "";
  const flush = () => {
    if (spelled) words.push(spelled);
    spelled = "";
  };
  for (const token of plain.split(/\s+/)) {
    // The ends first, or the mark in "word!" would become a letter.
    const read = token
      .replace(/^[^a-z0-9@$]+|[^a-z0-9@$]+$/g, "")
      .replace(/[013457@$!]/g, (c) => LETTER_FOR[c])
      // Only from three: two can be the spelling, and one letter fewer
      // makes another word of it.
      .replace(/([a-z])\1{2,}/g, stretched);
    for (const piece of read.split(/[^a-z]+/)) {
      if (!piece) continue;
      // Only single letters are run together. Joining longer pieces
      // would make words nobody wrote out of "go-ok".
      if (piece.length === 1) {
        spelled += piece;
        continue;
      }
      flush();
      words.push(piece);
    }
  }
  flush();
  return words;
}

/// `extra` is BLOCKED_WORDS: what one server's host adds to the list.
export function createFilter(extra = "") {
  const listed = [
    ...LISTED.map(rot13),
    ...extra.split(",").map((entry) => wordsOf(entry).join(" ")).filter(Boolean),
  ];
  return function refused(text) {
    return ["$1$1", "$1"].some((stretched) => {
      const words = wordsOf(text, stretched);
      const said = ` ${words.join(" ")} `;
      const singular = ` ${words.map((w) => w.replace(/s$/, "")).join(" ")} `;
      return listed.some((entry) => said.includes(` ${entry} `) || singular.includes(` ${entry} `));
    });
  };
}
