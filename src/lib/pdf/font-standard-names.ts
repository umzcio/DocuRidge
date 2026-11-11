/**
 * The names the Compact Font Format gives string identifiers 0 to 390
 * (Adobe Technical Note 5176, Appendix A), and StandardEncoding, which
 * `seac` names its two glyphs by. Identifiers 1 to 149 are the glyphs of
 * StandardEncoding in code order, so one list serves both.
 */

/** Standard strings by string identifier. */
export const CFF_STANDARD_STRINGS: readonly string[] = (
  '.notdef space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk '
  + 'plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal '
  + 'greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright '
  + 'asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright '
  + 'asciitilde exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft '
  + 'guillemotleft guilsinglleft guilsinglright fi fl endash dagger daggerdbl periodcentered paragraph bullet '
  + 'quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand questiondown grave acute '
  + 'circumflex tilde macron breve dotaccent dieresis ring cedilla hungarumlaut ogonek caron emdash AE ordfeminine '
  + 'Lslash Oslash OE ordmasculine ae dotlessi lslash oslash oe germandbls onesuperior logicalnot mu trademark Eth '
  + 'onehalf plusminus Thorn onequarter divide brokenbar degree thorn threequarters twosuperior registered minus '
  + 'eth multiply threesuperior copyright Aacute Acircumflex Adieresis Agrave Aring Atilde Ccedilla Eacute '
  + 'Ecircumflex Edieresis Egrave Iacute Icircumflex Idieresis Igrave Ntilde Oacute Ocircumflex Odieresis Ograve '
  + 'Otilde Scaron Uacute Ucircumflex Udieresis Ugrave Yacute Ydieresis Zcaron aacute acircumflex adieresis agrave '
  + 'aring atilde ccedilla eacute ecircumflex edieresis egrave iacute icircumflex idieresis igrave ntilde oacute '
  + 'ocircumflex odieresis ograve otilde scaron uacute ucircumflex udieresis ugrave yacute ydieresis zcaron '
  + 'exclamsmall Hungarumlautsmall dollaroldstyle dollarsuperior ampersandsmall Acutesmall parenleftsuperior '
  + 'parenrightsuperior twodotenleader onedotenleader zerooldstyle oneoldstyle twooldstyle threeoldstyle '
  + 'fouroldstyle fiveoldstyle sixoldstyle sevenoldstyle eightoldstyle nineoldstyle commasuperior '
  + 'threequartersemdash periodsuperior questionsmall asuperior bsuperior centsuperior dsuperior esuperior '
  + 'isuperior lsuperior msuperior nsuperior osuperior rsuperior ssuperior tsuperior ff ffi ffl parenleftinferior '
  + 'parenrightinferior Circumflexsmall hyphensuperior Gravesmall Asmall Bsmall Csmall Dsmall Esmall Fsmall Gsmall '
  + 'Hsmall Ismall Jsmall Ksmall Lsmall Msmall Nsmall Osmall Psmall Qsmall Rsmall Ssmall Tsmall Usmall Vsmall '
  + 'Wsmall Xsmall Ysmall Zsmall colonmonetary onefitted rupiah Tildesmall exclamdownsmall centoldstyle Lslashsmall '
  + 'Scaronsmall Zcaronsmall Dieresissmall Brevesmall Caronsmall Dotaccentsmall Macronsmall figuredash '
  + 'hypheninferior Ogoneksmall Ringsmall Cedillasmall questiondownsmall oneeighth threeeighths fiveeighths '
  + 'seveneighths onethird twothirds zerosuperior foursuperior fivesuperior sixsuperior sevensuperior eightsuperior '
  + 'ninesuperior zeroinferior oneinferior twoinferior threeinferior fourinferior fiveinferior sixinferior '
  + 'seveninferior eightinferior nineinferior centinferior dollarinferior periodinferior commainferior Agravesmall '
  + 'Aacutesmall Acircumflexsmall Atildesmall Adieresissmall Aringsmall AEsmall Ccedillasmall Egravesmall '
  + 'Eacutesmall Ecircumflexsmall Edieresissmall Igravesmall Iacutesmall Icircumflexsmall Idieresissmall Ethsmall '
  + 'Ntildesmall Ogravesmall Oacutesmall Ocircumflexsmall Otildesmall Odieresissmall OEsmall Oslashsmall '
  + 'Ugravesmall Uacutesmall Ucircumflexsmall Udieresissmall Yacutesmall Thornsmall Ydieresissmall 001.000 001.001 '
  + '001.002 001.003 Black Bold Book Light Medium Regular Roman Semibold'
).split(' ');

/** The code ranges StandardEncoding assigns, first and last code of each, in order. */
const STANDARD_ENCODING_RANGES: ReadonlyArray<readonly [number, number]> = [
  [32, 126], [161, 175], [177, 180], [182, 189], [191, 191], [193, 200], [202, 203], [205, 208], [225, 225], [227, 227],
  [232, 235], [241, 241], [245, 245], [248, 251],
];

/** The string identifier StandardEncoding gives each code; 0 (`.notdef`) for a code it leaves out. */
export const STANDARD_ENCODING_SIDS: readonly number[] = (() => {
  const sids = new Array<number>(256).fill(0);
  let sid = 1;
  for (const [first, last] of STANDARD_ENCODING_RANGES) for (let code = first; code <= last; code++) sids[code] = sid++;
  return sids;
})();
