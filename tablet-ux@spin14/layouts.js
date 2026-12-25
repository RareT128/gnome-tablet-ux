// Keyboards that use the whole width of a tablet: 15 columns and 5 rows, with digits, punctuation
// and Tab where the real ones have them. The keys are described as in GNOME's own models, see
// /org/gnome/shell/osk-layouts/ in its resources. Languages without a layout here keep GNOME's.

const LAYOUTS = {
    us: {
        letters: 'ABC',
        rows: ["`1234567890-=", 'qwertyuiop[]\\', "asdfghjkl;'", 'zxcvbnm,./'],
        shift: ['~!@#$%^&*()_+', 'QWERTYUIOP{}|', 'ASDFGHJKL:"', 'ZXCVBNM<>?'],
        more: {
            e: 'èéêëē', u: 'ûüùúū', i: 'îïíīì', o: 'ôöòóœøō', a: 'àáâäæãåā', s: 'ß', c: 'ç', n: 'ñ',
            E: 'ÈÉÊËĒ', U: 'ÛÜÙÚŪ', I: 'ÎÏÍĪÌ', O: 'ÔÖÒÓŒØŌ', A: 'ÀÁÂÄÆÃÅĀ', S: 'ẞ', C: 'Ç', N: 'Ñ',
            '-': '–—_', '.': '…•',
        },
    },
    ua: {
        letters: 'АБВ',
        rows: ["'1234567890-=", 'йцукенгшщзхїґ', 'фівапролджє', 'ячсмитьбю,.'],
        shift: ['₴!"№;%:?*()_+', 'ЙЦУКЕНГШЩЗХЇҐ', 'ФІВАПРОЛДЖЄ', 'ЯЧСМИТЬБЮ!?'],
        more: {
            "'": '’ʼ"', 'ь': 'ъы', 'Ь': 'ЪЫ', 'е': 'ё', 'Е': 'Ё', '-': '–—_', '.': '…?!:;', ',': ';:!?',
        },
    },
};

const SYMBOLS = ["`1234567890-=", '!@#$%^&*(){}|', '[]<>/\\:;\'"?~_', '+№₴€£§°•–—«»“”…'];
const MORE_SYMBOLS = {
    1: '¹½⅓¼', 2: '²⅔', 3: '³¾', 0: '⁰∅', '%': '‰', '=': '≠≈±', '*': '×÷', '<': '≤←', '>': '≥→', '^': '↑↓',
    '€': '$¥¢', '“': '„‘', '”': '’', '!': '¡', '?': '¿', '§': '¶©®™', '°': '′″', '•': '★✓',
};

// Swaps keys that an address needs often for ones it never has.
const FOR_EMAIL = {';': '_', "'": '@', ':': '-', '"': '@'};
const FOR_URL = {';': ':', "'": '_', ':': '~', '"': '@'};

const key = (iconName, action, width, extra = {}) => ({iconName, action, width, ...extra});
const press = (iconName, keyval, width = 1) => ({iconName, keyval, width});
const BACKSPACE = key('osk-delete-symbolic', 'delete', 2);
const ENTER = press('osk-enter-symbolic', '0xff0d', 2);
const TAB = {label: 'Tab', keyval: '0xff09', width: 1.5};
const ESC = {label: 'Esc', keyval: '0xff1b'};
const CTRL = {label: 'Ctrl', action: 'modifier', keyval: '0xffe3', width: 1.5};
const ALT = {label: 'Alt', action: 'modifier', keyval: '0xffe9', width: 1.5};
const [LEFT, UP, RIGHT, DOWN] = ['previous', 'up', 'next', 'down']
    .map((way, i) => press(`go-${way}-symbolic`, `0xff5${i + 1}`));

/**
 * The rows of every level of a layout: {default, shift, opt}, or null if there is none for this
 * group ('us', 'ua+winkeys', …). kind: 'text', 'email', 'url' or 'terminal'. `name` is written on
 * the space bar. Our own actions: 'shift', 'caps', 'level' (with `level`), 'language'.
 */
export function layoutFor(group, kind, {name = '', emoji = true} = {}) {
    // addresses are written in latin letters whatever is being typed otherwise
    const latin = kind === 'email' || kind === 'url';
    const own = LAYOUTS[latin ? 'us' : group.replace(/\+.*/, '')];
    if (!own)
        return null;
    const swap = kind === 'email' ? FOR_EMAIL : kind === 'url' ? FOR_URL : {};
    const char = (more, above) => (c, i) => {
        const at = swap[c] ?? c;
        const extra = [...new Set([...above?.[i] && above[i].toLowerCase() !== c ? above[i] : '', ...more[at] ?? ''])];
        return {strings: [at, ...extra.filter(e => e !== at)]};
    };
    const wide = (keys, width) => keys.with(-1, {...keys.at(-1), width});

    const bottom = (level, label) => kind === 'terminal'
        ? [key(null, 'level', 1.5, {label, level}), CTRL, ALT, key('osk-layout-symbolic', 'language', 1),
            {strings: [' '], label: name, width: 4}, LEFT, UP, DOWN, RIGHT, key('osk-hide-symbolic', 'hide', 1.5)]
        : [key(null, 'level', 2, {label, level}), key('osk-layout-symbolic', 'language', 1.5),
            ...emoji ? [key('osk-emoji-picker-symbolic', 'emoji', 1)] : [],
            {strings: [' '], label: name, width: emoji ? 6.5 : 7.5}, LEFT, RIGHT, key('osk-hide-symbolic', 'hide', 2)];

    const letters = ([first, second, third, fourth], more, above = null) => {
        const digits = [...first].map(char(more, above?.[0]));
        const shift = key('osk-shift-symbolic', 'shift', (15 - fourth.length) / 2);
        if (kind === 'terminal')
            digits[0] = ESC;
        return [
            [...digits, BACKSPACE],
            [TAB, ...wide([...second].map(char(more)), 1.5)],
            [key('osk-caps-lock-symbolic', 'caps', 2), ...[...third].map(char(more)), ENTER],
            [shift, ...[...fourth].map(char(more)), shift],
            bottom('opt', '?123'),
        ];
    };
    const [first, second, third, fourth] = SYMBOLS.map(row => [...row].map(char(MORE_SYMBOLS)));
    return {
        default: letters(own.rows, own.more, own.shift),
        shift: letters(own.shift, own.more),
        opt: [[...first, BACKSPACE], [TAB, ...wide(second, 1.5)], [...third, ENTER], fourth, bottom('default', own.letters)],
    };
}
