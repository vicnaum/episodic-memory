/**
 * How an exchange is cut into search pieces.
 *
 * The start piece is the text the plugin has always embedded: the first
 * START_CHARS characters of the exchange text. Its vector lives in
 * vec_exchanges, unchanged, so databases written before pieces existed stay
 * valid and nothing short is ever re-embedded.
 *
 * About 40% of exchanges are longer than that, and the start vector says
 * nothing about their remainder. Those exchanges also get continuation pieces
 * that cover the rest of the text, stored in vec_pieces. A search scores an
 * exchange by its best piece, so a question about something said late in a
 * long answer can still find it.
 *
 * Continuation pieces follow the usual recursive splitting: cut at paragraph
 * breaks first, then line breaks, then sentence ends, and hard-cut only text
 * with none of those; pack the parts greedily up to PIECE_CHARS and repeat the
 * last PIECE_OVERLAP_CHARS of each piece at the start of the next, so a point
 * that straddles a cut lands whole in one piece. Measured end to end on 49k
 * real exchanges, together with the keyword index: on 40 questions about the
 * later part of long exchanges, the mean reciprocal rank rose from 0.20 to
 * 0.25, and a blind judge preferred the new results 6 to 1 (3 ties).
 */
/** Characters covered by the start piece (and by the vector in vec_exchanges). */
export const START_CHARS = 2000;
/** Target size of a continuation piece. Below START_CHARS so a piece is never cut again by the embedder. */
export const PIECE_CHARS = 1800;
/** Characters repeated between neighbouring continuation pieces. */
export const PIECE_OVERLAP_CHARS = 300;
/** The text an exchange is embedded and searched as: user message, assistant message, tool names. */
export function exchangeText(userMessage, assistantMessage, toolNames) {
    let text = `User: ${userMessage}\n\nAssistant: ${assistantMessage}`;
    if (toolNames && toolNames.length > 0) {
        text += `\n\nTools: ${toolNames.join(', ')}`;
    }
    return text;
}
/** The start piece: exactly what the start vector has always been computed from. */
export function startPiece(text) {
    return text.substring(0, START_CHARS);
}
/** True when the text runs past the start piece and therefore needs continuation pieces. */
export function needsContinuationPieces(text) {
    return text.length > START_CHARS;
}
/**
 * Split text into parts no longer than `size`: paragraphs, then lines, then
 * sentences, then hard cuts. Empty parts are dropped.
 */
export function splitIntoParts(text, size) {
    const parts = [];
    for (const paragraph of text.split(/\n\s*\n/)) {
        if (paragraph.length <= size) {
            parts.push(paragraph);
            continue;
        }
        for (const line of paragraph.split('\n')) {
            if (line.length <= size) {
                parts.push(line);
                continue;
            }
            for (const sentence of line.split(/(?<=[.!?])\s+/)) {
                if (sentence.length <= size) {
                    parts.push(sentence);
                    continue;
                }
                for (let i = 0; i < sentence.length; i += size)
                    parts.push(sentence.slice(i, i + size));
            }
        }
    }
    return parts.filter(p => p.trim().length > 0);
}
/**
 * Pack parts greedily into pieces of at most `size` characters. Each new piece
 * starts with the trailing parts of the previous one, up to `overlap` chars.
 */
export function packParts(parts, size, overlap) {
    const pieces = [];
    let buf = [];
    let len = 0;
    for (const part of parts) {
        if (buf.length > 0 && len + part.length + 2 > size) {
            pieces.push(buf.join('\n\n'));
            const keep = [];
            let kept = 0;
            for (let i = buf.length - 1; i >= 0; i--) {
                if (kept + buf[i].length + 2 > overlap)
                    break;
                keep.unshift(buf[i]);
                kept += buf[i].length + 2;
            }
            buf = keep;
            len = kept;
        }
        buf.push(part);
        len += part.length + 2;
    }
    if (buf.length > 0)
        pieces.push(buf.join('\n\n'));
    return pieces;
}
/**
 * Continuation pieces for the text after the start piece. They begin
 * PIECE_OVERLAP_CHARS before the start piece ends (moved forward to the next
 * whitespace, so no word is cut), to overlap with it like any two pieces do.
 * Returns [] when the text fits in the start piece.
 */
export function continuationPieces(text) {
    if (!needsContinuationPieces(text))
        return [];
    let from = START_CHARS - PIECE_OVERLAP_CHARS;
    const nextSpace = text.slice(from, START_CHARS).search(/\s/);
    if (nextSpace >= 0)
        from += nextSpace + 1;
    return packParts(splitIntoParts(text.slice(from), PIECE_CHARS), PIECE_CHARS, PIECE_OVERLAP_CHARS);
}
