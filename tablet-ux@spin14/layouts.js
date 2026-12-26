// Keyboards that use the whole width of a tablet: 15 columns and 5 rows, with digits, punctuation
// and Tab where the real ones have them. Or in two halves of 6 columns and 4 rows, for the thumbs of
// somebody who holds the tablet in both hands: the letters are where a phone has them. The keys are
// described as in GNOME's own models, see /org/gnome/shell/osk-layouts/ in its resources. Languages
// without a layout here keep GNOME's.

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
        halves: ['qwert yuiop', "asdfg hjkl'", 'zxcv bnm,'],       // a space between the two
    },
    ua: {
        letters: 'АБВ',
        rows: ["'1234567890-=", 'йцукенгшщзхїґ', 'фівапролджє', 'ячсмитьбю,.'],
        shift: ['₴!"№;%:?*()_+', 'ЙЦУКЕНГШЩЗХЇҐ', 'ФІВАПРОЛДЖЄ', 'ЯЧСМИТЬБЮ!?'],
        more: {
            "'": '’ʼ"', 'ь': 'ъы', 'Ь': 'ЪЫ', 'е': 'ё', 'Е': 'Ё', '-': '–—_', '.': '…?!:;', ',': ';:!?',
        },
        // the apostrophe, common in the language, has the key of ґ, which is rare and lies behind г
        halves: ['йцукен гшщзхї', "фівапр олджє'", 'ячсми тьбю,'],
        halvesMore: {'г': 'ґ', 'Г': 'Ґ'},
    },
};

const SYMBOLS = ["`1234567890-=", '!@#$%^&*(){}|', '[]<>/\\:;\'"?~_', '+№₴€£§°•–—«»“”…'];
const MORE_SYMBOLS = {
    1: '¹½⅓¼', 2: '²⅔', 3: '³¾', 0: '⁰∅', '%': '‰', '=': '≠≈±', '*': '×÷', '<': '≤←', '>': '≥→', '^': '↑↓',
    '€': '$¥¢', '“': '„‘', '”': '’', '!': '¡', '?': '¿', '§': '¶©®™', '°': '′″', '•': '★✓',
};

// In halves there is room for fewer keys: the signs behind these ones are all the others.
const HALVES_SYMBOLS = ['12345 67890', '-/:;( )₴&@"', '#%*+= ,?!\''];
const HALVES_MORE_SYMBOLS = {
    ...MORE_SYMBOLS,
    '-': '_–—', '/': '\\|', '(': '[{<«', ')': ']}>»', '₴': '$€£¥¢', '&': '§', '"': '“”„«»', '#': '№~^`',
    '%': '‰°', '*': '×÷•★✓', '+': '±', '=': '≠≈≤≥', "'": '’‘ʼ`', '.': '…•',
};
// what else the signs next to the letters do when they are held
const HALVES_MORE = {',': ';:-!?', '.': '?!…-:;', "'": '"’ʼ', '_': '-', '/': ':?=&#'};

// Swaps keys that an address needs often for ones it never has.
const FOR_EMAIL = {';': '_', "'": '@', ':': '-', '"': '@'};
const FOR_URL = {';': ':', "'": '_', ':': '~', '"': '@'};
// the halves have no key for / and _ at all, and addresses have no commas
const HALVES_FOR_EMAIL = {...FOR_EMAIL, ',': '_', '!': '_'};
const HALVES_FOR_URL = {...FOR_URL, ',': '/', '!': '/'};

const key = (iconName, action, width, extra = {}) => ({iconName, action, width, ...extra});
const press = (iconName, keyval, width = 1) => ({iconName, keyval, width});
const BACKSPACE = key('osk-delete-symbolic', 'delete', 2);
const ENTER = press('osk-enter-symbolic', '0xff0d', 2);
const TAB = {label: 'Tab', keyval: '0xff09', width: 1.5};
const ESC = {label: 'Esc', keyval: '0xff1b'};
const CTRL = {label: 'Ctrl', action: 'modifier', keyval: '0xffe3', width: 1.5};
const ALT = {label: 'Alt', action: 'modifier', keyval: '0xffe9', width: 1.5};
const LANGUAGE = key('osk-layout-symbolic', 'language', 1);
const EMOJI = key('osk-emoji-picker-symbolic', 'emoji', 1);
const SHIFT = key('osk-shift-symbolic', 'shift', 1);
const [LEFT, UP, RIGHT, DOWN] = ['previous', 'up', 'next', 'down']
    .map((way, i) => press(`go-${way}-symbolic`, `0xff5${i + 1}`));

// The two halves of a row. Each fills its 6 columns; `leftOffset` in the first key of the right one
// says that the gap comes before it, however wide the screen makes that.
const join = (left, right) => [...left, {...right[0], leftOffset: 1}, ...right.slice(1)];
const share = keys => keys.map(k => ({...k, width: 6 / keys.length}));

/**
 * The rows of every level of a layout: {default, shift, opt}, or null if there is none for this
 * group ('us', 'ua+winkeys', …). kind: 'text', 'email', 'url' or 'terminal'. `name` is written on
 * the space bar. halves: in two halves, except for a terminal, which needs all of its keys.
 * Our own actions: 'shift', 'caps', 'level' (with `level`), 'language', 'halves' (from one kind of
 * keyboard to the other).
 */
export function layoutFor(group, kind, {name = '', emoji = true, halves = false} = {}) {
    // addresses are written in latin letters whatever is being typed otherwise
    const latin = kind === 'email' || kind === 'url';
    const own = LAYOUTS[latin ? 'us' : group.replace(/\+.*/, '')];
    if (!own)
        return null;
    const swap = kind === 'email' ? FOR_EMAIL : kind === 'url' ? FOR_URL : {};
    const char = (more, above, swaps = swap) => (c, i) => {
        const at = swaps[c] ?? c;
        const extra = [...new Set([...above?.[i] && above[i].toLowerCase() !== c ? above[i] : '', ...more[at] ?? ''])];
        return {strings: [at, ...extra.filter(e => e !== at)]};
    };
    const wide = (keys, width) => keys.with(-1, {...keys.at(-1), width});
    if (halves && kind !== 'terminal') {
        const swaps = kind === 'email' ? HALVES_FOR_EMAIL : kind === 'url' ? HALVES_FOR_URL : {};
        // 'qwert yuiop' to the keys of both halves; above: what comes first when they are held
        const split = (text, more, above, swapped = swaps) => {
            const end = text.indexOf(' ');
            const keys = [...text.replace(' ', '')].map(char(more, above, swapped));
            return [keys.slice(0, end), keys.slice(end)];
        };
        const bottom = (level, label, second, full) => join(
            [key(null, 'level', 1.5, {label, level}), second, key('tux-join-symbolic', 'halves', 1),
                {strings: [' '], label: name, width: 2.5}],
            // the right thumb's space bar is the longer one: it is what that thumb does most
            [{strings: [' '], width: 3}, full, {...ENTER, width: 1}, key('osk-hide-symbolic', 'hide', 1)]);
        const page = ([first, second, third], more, [left, right], last) => [
            join(share(first[0]), share(first[1])),
            join(share(second[0]), share(second[1])),
            join(share([...left, ...third[0]]), share([...third[1], ...right])),
            last(char(more, null, swaps)),
        ];
        const letters = (texts, more, full) => page(
            texts.map((text, i) => split(text, more, i ? null : '1234567890')), more, [[SHIFT], [BACKSPACE]],
            sign => bottom('opt', '?123', LANGUAGE, sign(full, 0)));
        const more = {...own.more, ...HALVES_MORE, ...own.halvesMore};
        const symbols = HALVES_SYMBOLS.map(text => split(text, HALVES_MORE_SYMBOLS, null, {}));
        return {
            default: letters(own.halves, more, '.'),
            shift: letters(own.halves.map(t => t.toUpperCase().replace(',', '!').replace("'", '"')), more, '?'),
            opt: page(symbols, HALVES_MORE_SYMBOLS, [[], [BACKSPACE]],
                () => bottom('default', own.letters, emoji ? EMOJI : LANGUAGE,
                    char(HALVES_MORE_SYMBOLS, null, {})('.', 0))),
        };
    }

    const bottom = (level, label) => kind === 'terminal'
        ? [key(null, 'level', 1.5, {label, level}), CTRL, ALT, LANGUAGE,
            {strings: [' '], label: name, width: 4}, LEFT, UP, DOWN, RIGHT, key('osk-hide-symbolic', 'hide', 1.5)]
        : [key(null, 'level', 2, {label, level}), {...LANGUAGE, width: 1.5},
            ...emoji ? [EMOJI] : [],
            {strings: [' '], label: name, width: emoji ? 5.5 : 6.5}, LEFT, RIGHT,
            key('tux-part-symbolic', 'halves', 1), key('osk-hide-symbolic', 'hide', 2)];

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
