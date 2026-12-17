/**
 * Curated Open Font License (OFL-1.1) typography pack for SONY video production and mechanical font hygiene checks.
 * Avoids web/office cliché defaults (Arial, Roboto, Helvetica, Liberation, DejaVu, Open Sans, Lato) and pins SHA-256
 * digests for authentic studio display sans, geometric sans, condensed impact, monospace, and classic editorial serif
 * families installed locally (`~/.local/share/fonts/sony`) and baked into the container (`/usr/local/share/fonts/sony`).
 */

export type SonyFontRole = "display_sans" | "geometric_sans" | "editorial_serif" | "condensed_impact" | "mono";

export interface SonyFontFile {
  filename: string;
  url: string;
  zipPath?: string;
  sha256: string;
}

export interface SonyFontEntry {
  family: string;
  role: SonyFontRole;
  styleHint: string;
  license: "OFL-1.1";
  files: readonly SonyFontFile[];
}

export interface SonyFontZipExtra {
  family: string;
  role: SonyFontRole;
  license: "OFL-1.1";
  filename: string;
  zipPath: string;
  sha256: string;
}

/**
 * Checks whether raw bytes begin with a genuine sfnt / TrueType / OpenType / TTC header (`00 01 00 00`, `OTTO`,
 * `ttcf`, `true`) rather than an HTML error page, UTF-8 text stub, or truncated blob.
 */
export function isValidFontBinary(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  const b3 = bytes[3] ?? 0;
  // Reject HTML / XML error payloads immediately.
  if (b0 === 0x3c) return false;
  const tag = String.fromCharCode(b0, b1, b2, b3);
  if (tag === "OTTO" || tag === "ttcf" || tag === "true") return true;
  return b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00;
}

/**
 * Cliché or generic OS/browser fallback font families that SONY must never use on any job.
 */
export const CLICHE_SYSTEM_FONT_PATTERN =
  /^(?:arial|helvetica(?:\s+neue)?|times\s+new\s+roman|courier(?:\s+new)?|verdana|tahoma|trebuchet\s+ms|segoe\s+ui|roboto(?:\s+condensed|\s+mono|\s+slab)?|open\s+sans|lato|calibri|cambria|dejavu\s+(?:sans|serif|sans\s+mono)|liberation\s+(?:sans|serif|mono)|noto\s+sans|ubuntu|comic\s+sans(?:\s+ms)?|sans-serif|serif|monospace|system-ui|-apple-system|blinkmacsystemfont)(?:\s+(?:thin|extralight|light|regular|medium|semibold|bold|extrabold|black|italic))*$/i;

/** Returns true when a declared font family resolves to a cliché or generic OS/web fallback font. */
export function isClicheSystemFont(fontName: string): boolean {
  const tokens = fontName
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const primary = tokens[0] ?? "";
  return CLICHE_SYSTEM_FONT_PATTERN.test(primary);
}

const GF_OFL = "https://raw.githubusercontent.com/google/fonts/main/ofl";
const GEIST_TTF = "https://raw.githubusercontent.com/vercel/geist-font/main/fonts/Geist/ttf";

export const SONY_FONT_PACK: readonly SonyFontEntry[] = [
  {
    family: "Inter",
    role: "display_sans",
    styleHint: "High-optical-size grotesk variable sans for clean editorial subtitles and UI callouts.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Inter[opsz,wght].ttf",
        url: `${GF_OFL}/inter/Inter%5Bopsz%2Cwght%5D.ttf`,
        sha256: "29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031",
      },
      {
        filename: "Inter-Italic[opsz,wght].ttf",
        url: `${GF_OFL}/inter/Inter-Italic%5Bopsz%2Cwght%5D.ttf`,
        sha256: "acd98e64795781b2058f07b18475e0ecee2a0fe2b42a49e2f9e37d0d6bf66ce6",
      },
    ],
  },
  {
    family: "Geist",
    role: "display_sans",
    styleHint: "Sharp 2026 Neo-Grotesk sans across Regular to Black weights for high-contrast kinetic lockups.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Geist-Regular.ttf",
        url: `${GEIST_TTF}/Geist-Regular.ttf`,
        sha256: "85a1c6b18a6b0a06dfe9fd4f6d6a5d4979f74ec861eaef4bc7868b5492b8a117",
      },
      {
        filename: "Geist-Medium.ttf",
        url: `${GEIST_TTF}/Geist-Medium.ttf`,
        sha256: "3a3b36f0d0b981f4857f7f00eeef4a5ee123605575d362ab31ee7c19e3d11f2f",
      },
      {
        filename: "Geist-SemiBold.ttf",
        url: `${GEIST_TTF}/Geist-SemiBold.ttf`,
        sha256: "b9f52322d6d20a7ff1e7fe1310ff12ec851aebb83d24f8b4f1d4149298f489b2",
      },
      {
        filename: "Geist-Bold.ttf",
        url: `${GEIST_TTF}/Geist-Bold.ttf`,
        sha256: "3f21f02b827228c3f0c5fb230d027b5a1a263013618e8052bc1b3c5692812c88",
      },
      {
        filename: "Geist-Black.ttf",
        url: `${GEIST_TTF}/Geist-Black.ttf`,
        sha256: "558a58b06cd4cbc57117fae2f905648f0d7c88d89bbdb497d64d5317b1b19a36",
      },
    ],
  },
  {
    family: "Bricolage Grotesque",
    role: "display_sans",
    styleHint: "Expressive high-contrast grotesque with width and optical-size axes for punchy hero titles.",
    license: "OFL-1.1",
    files: [
      {
        filename: "BricolageGrotesque[opsz,wdth,wght].ttf",
        url: `${GF_OFL}/bricolagegrotesque/BricolageGrotesque%5Bopsz%2Cwdth%2Cwght%5D.ttf`,
        sha256: "413e7357809ddd12fd80a96a8a396de0e401638d4acd3cb3e37532f0472ac682",
      },
    ],
  },
  {
    family: "Instrument Sans",
    role: "display_sans",
    styleHint: "Compact editorial sans paired naturally with Instrument Serif Italic.",
    license: "OFL-1.1",
    files: [
      {
        filename: "InstrumentSans[wdth,wght].ttf",
        url: `${GF_OFL}/instrumentsans/InstrumentSans%5Bwdth%2Cwght%5D.ttf`,
        sha256: "b24f1812584816958afcf22e22d08e44318c5e51651e25d2438efdde389b33b1",
      },
      {
        filename: "InstrumentSans-Italic[wdth,wght].ttf",
        url: `${GF_OFL}/instrumentsans/InstrumentSans-Italic%5Bwdth%2Cwght%5D.ttf`,
        sha256: "a74203cc5066a3b2f8de1a7b0887ef897773c2319dc86c911f8e85350cde0d07",
      },
    ],
  },
  {
    family: "Plus Jakarta Sans",
    role: "geometric_sans",
    styleHint: "Warm modern geometric sans for authority talking-head subtitles and brand callouts.",
    license: "OFL-1.1",
    files: [
      {
        filename: "PlusJakartaSans[wght].ttf",
        url: `${GF_OFL}/plusjakartasans/PlusJakartaSans%5Bwght%5D.ttf`,
        sha256: "89b3fb38aa0d275d7a731d0d817a4f1622b316b4d7fbdedcf02ee9099ff68bc8",
      },
      {
        filename: "PlusJakartaSans-Italic[wght].ttf",
        url: `${GF_OFL}/plusjakartasans/PlusJakartaSans-Italic%5Bwght%5D.ttf`,
        sha256: "9529eb888668b6a3c6dd75b6341a2fc5263fb6c9e788822e6117c29dd9e8b115",
      },
    ],
  },
  {
    family: "DM Sans",
    role: "geometric_sans",
    styleHint: "Clean low-contrast geometric sans for crisp captions and multi-line reading lockups.",
    license: "OFL-1.1",
    files: [
      {
        filename: "DMSans[opsz,wght].ttf",
        url: `${GF_OFL}/dmsans/DMSans%5Bopsz%2Cwght%5D.ttf`,
        sha256: "8cd08d97e89c24d0aa92edd2f0f4c8ee6195eee9b7c9f154865a58b02f0c1c0d",
      },
      {
        filename: "DMSans-Italic[opsz,wght].ttf",
        url: `${GF_OFL}/dmsans/DMSans-Italic%5Bopsz%2Cwght%5D.ttf`,
        sha256: "22259c0cc8237221b80f44c76ba8d36e6bce3cda72779f5b2773643d499720ae",
      },
    ],
  },
  {
    family: "Montserrat",
    role: "geometric_sans",
    styleHint: "Wide bold geometric display for behind-head hero words and strong contrast blocks.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Montserrat[wght].ttf",
        url: `${GF_OFL}/montserrat/Montserrat%5Bwght%5D.ttf`,
        sha256: "0f7b311b2f3279e4eef9b2f968bcdbab6e28f4daeb1f049f4f278a902bcd82f7",
      },
      {
        filename: "Montserrat-Italic[wght].ttf",
        url: `${GF_OFL}/montserrat/Montserrat-Italic%5Bwght%5D.ttf`,
        sha256: "51607f316bc020e59f03cbf51543eecffbea501c0b31d73e5b82927c5cca442c",
      },
    ],
  },
  {
    family: "Poppins",
    role: "geometric_sans",
    styleHint: "Rounded geometric static weights (Regular to Black) for commercial reels and kinetic decks.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Poppins-Regular.ttf",
        url: `${GF_OFL}/poppins/Poppins-Regular.ttf`,
        zipPath: "2026_free/poppins.ttf",
        sha256: "7e65201e9b79159e2300267cc885e16c8dcef2424cdfa09a29bfb0980a94a7ba",
      },
      {
        filename: "Poppins-SemiBold.ttf",
        url: `${GF_OFL}/poppins/Poppins-SemiBold.ttf`,
        sha256: "d3bf1bdaf0550e83da9ac0b1d1d9fe6db086835a83aa28578e609a394b9a0286",
      },
      {
        filename: "Poppins-Bold.ttf",
        url: `${GF_OFL}/poppins/Poppins-Bold.ttf`,
        sha256: "983676516167748b74de6f4771fb384c664fd913acb8b471122ecacf5da5ea6c",
      },
      {
        filename: "Poppins-ExtraBold.ttf",
        url: `${GF_OFL}/poppins/Poppins-ExtraBold.ttf`,
        sha256: "f2ab17c1a63a0ecc12c2461848fc8a469395e3cd2d641803e889c643d9f958e1",
      },
      {
        filename: "Poppins-Black.ttf",
        url: `${GF_OFL}/poppins/Poppins-Black.ttf`,
        sha256: "d82aaaf98a9283f9a8edd24e51173337d8eaf09e25cd3d98831f8ec8461748a1",
      },
    ],
  },
  {
    family: "Work Sans",
    role: "geometric_sans",
    styleHint: "Balanced neutral sans for supporting statements and clean secondary captions.",
    license: "OFL-1.1",
    files: [
      {
        filename: "WorkSans[wght].ttf",
        url: `${GF_OFL}/worksans/WorkSans%5Bwght%5D.ttf`,
        sha256: "f50f61f2ba738e239442d40bf1069adb195c224b6a5a73a581fc2f3ed62a9f63",
      },
    ],
  },
  {
    family: "Source Sans 3",
    role: "display_sans",
    styleHint: "Legible humanist sans for dense documentary quotes and split-screen copy.",
    license: "OFL-1.1",
    files: [
      {
        filename: "SourceSans3[wght].ttf",
        url: `${GF_OFL}/sourcesans3/SourceSans3%5Bwght%5D.ttf`,
        sha256: "042fe2cc0b933e328410d7acbd0aa6a1873dca5aef81875f4bc214b08825c7b9",
      },
    ],
  },
  {
    family: "Bebas Neue",
    role: "condensed_impact",
    styleHint: "Tall condensed all-caps display for dramatic hooks and behind-head impact words.",
    license: "OFL-1.1",
    files: [
      {
        filename: "BebasNeue-Regular.ttf",
        url: `${GF_OFL}/bebasneue/BebasNeue-Regular.ttf`,
        sha256: "08e4623805102d819f58601e46e345648846075e363b2ceb23313c2d1c83ec73",
      },
    ],
  },
  {
    family: "Space Grotesk",
    role: "display_sans",
    styleHint: "Secondary studio extra: geometric kinetic grotesk with crisp tight tracking on heavy weights.",
    license: "OFL-1.1",
    files: [
      {
        filename: "SpaceGrotesk[wght].ttf",
        url: `${GF_OFL}/spacegrotesk/SpaceGrotesk%5Bwght%5D.ttf`,
        sha256: "acad6de1fc93436f5c0f1f4137751ef04f1aea3063e7036535970ffcfbd79f72",
      },
    ],
  },
  {
    family: "Host Grotesk",
    role: "display_sans",
    styleHint: "Secondary studio extra: contemporary editorial grotesk with italic axis for documentary sequences.",
    license: "OFL-1.1",
    files: [
      {
        filename: "HostGrotesk[wght].ttf",
        url: `${GF_OFL}/hostgrotesk/HostGrotesk%5Bwght%5D.ttf`,
        sha256: "74c77b8e850d58dd3d8b22e39111a73bef3450de9fb57018ef99119f2d484f5d",
      },
      {
        filename: "HostGrotesk-Italic[wght].ttf",
        url: `${GF_OFL}/hostgrotesk/HostGrotesk-Italic%5Bwght%5D.ttf`,
        sha256: "8e16d5b25106332b4330ab02f59bfeb7bb40ba0c060c3053f4c08d4ca8ae4d22",
      },
    ],
  },
  {
    family: "Syne",
    role: "display_sans",
    styleHint: "Wide architectural display face for art-directed hooks and poster frames.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Syne[wght].ttf",
        url: `${GF_OFL}/syne/Syne%5Bwght%5D.ttf`,
        sha256: "ce5ac77142a65cab2248a1a2ebb740b1d4d9c20b52488877d3ff664d1356104a",
      },
    ],
  },
  {
    family: "JetBrains Mono",
    role: "mono",
    styleHint: "Precision monospace for numerical stats, counters, prices, and timecode motifs.",
    license: "OFL-1.1",
    files: [
      {
        filename: "JetBrainsMono[wght].ttf",
        url: `${GF_OFL}/jetbrainsmono/JetBrainsMono%5Bwght%5D.ttf`,
        sha256: "48715a42ec242c21e9f02692891e147d022299a52e48d5e413e1a942193ffeda",
      },
    ],
  },
  {
    family: "Instrument Serif",
    role: "editorial_serif",
    styleHint: "High-fashion condensed editorial serif italic for emphasis words inside sans headlines.",
    license: "OFL-1.1",
    files: [
      {
        filename: "InstrumentSerif-Regular.ttf",
        url: `${GF_OFL}/instrumentserif/InstrumentSerif-Regular.ttf`,
        sha256: "498efd461f6ddfcb7a111bf9a565709d2085d48201d501ead960d93e84ffbb88",
      },
      {
        filename: "InstrumentSerif-Italic.ttf",
        url: `${GF_OFL}/instrumentserif/InstrumentSerif-Italic.ttf`,
        sha256: "08939b8bdf534afec24ae0ef5e03f948940cd9a8fe08e7fecbad040e62327385",
      },
    ],
  },
  {
    family: "Playfair Display",
    role: "editorial_serif",
    styleHint: "Classic high-contrast transition serif (Bodoni/Didone heritage) for luxury & authority accent words.",
    license: "OFL-1.1",
    files: [
      {
        filename: "PlayfairDisplay[wght].ttf",
        url: `${GF_OFL}/playfairdisplay/PlayfairDisplay%5Bwght%5D.ttf`,
        sha256: "c40f2293766a503bc70cce9e512ef844a4ccb7cbcde792fe2ea31d191917d8d6",
      },
      {
        filename: "PlayfairDisplay-Italic[wght].ttf",
        url: `${GF_OFL}/playfairdisplay/PlayfairDisplay-Italic%5Bwght%5D.ttf`,
        sha256: "a5e26dc5e2e77fb2803a0bf02fd4f81ee136ec8dea863ccdb0c59a263b21378b",
      },
    ],
  },
  {
    family: "EB Garamond",
    role: "editorial_serif",
    styleHint: "Historical Garamond revival serif for literary, legal, and institutional storytelling.",
    license: "OFL-1.1",
    files: [
      {
        filename: "EBGaramond[wght].ttf",
        url: `${GF_OFL}/ebgaramond/EBGaramond%5Bwght%5D.ttf`,
        sha256: "ef9512f92f6d579e5dc75af59a5a4b1b8b47d2eda89e00b954d44520e5369027",
      },
      {
        filename: "EBGaramond-Italic[wght].ttf",
        url: `${GF_OFL}/ebgaramond/EBGaramond-Italic%5Bwght%5D.ttf`,
        sha256: "bba2c4499c93c9612b90b9825d32b07da52fce2fe57562a1eb6b833553f93c4e",
      },
    ],
  },
  {
    family: "Libre Baskerville",
    role: "editorial_serif",
    styleHint:
      "Classical Baskerville revival with strong screen legibility for testimonial quotes and thesis statements.",
    license: "OFL-1.1",
    files: [
      {
        filename: "LibreBaskerville[wght].ttf",
        url: `${GF_OFL}/librebaskerville/LibreBaskerville%5Bwght%5D.ttf`,
        sha256: "05a95421961341c5b2556285e8415df9db27dab4f4abe22b446b3c6a8b916c5d",
      },
      {
        filename: "LibreBaskerville-Italic[wght].ttf",
        url: `${GF_OFL}/librebaskerville/LibreBaskerville-Italic%5Bwght%5D.ttf`,
        sha256: "223959683dc73ec4437bd61fabaa4b3f22209e22855ffd3aee36ba61a5116e97",
      },
    ],
  },
  {
    family: "Newsreader",
    role: "editorial_serif",
    styleHint: "Modern newspaper editorial serif; pairs cleanly with Host Grotesk and Space Grotesk.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Newsreader[opsz,wght].ttf",
        url: `${GF_OFL}/newsreader/Newsreader%5Bopsz%2Cwght%5D.ttf`,
        sha256: "8a08d13f8a6c0d51be379a60af84f945f65369a67e509ee3c3bdcc421254d7c1",
      },
      {
        filename: "Newsreader-Italic[opsz,wght].ttf",
        url: `${GF_OFL}/newsreader/Newsreader-Italic%5Bopsz%2Cwght%5D.ttf`,
        sha256: "796668611f80b64d5adf182fde3b6f29ed83b4e7cbec7b96937e84ac01364792",
      },
    ],
  },
  {
    family: "DM Serif Display",
    role: "editorial_serif",
    styleHint: "High-impact editorial serif static pair (Regular + Italic) for dramatic mixed-type emphasis.",
    license: "OFL-1.1",
    files: [
      {
        filename: "DMSerifDisplay-Regular.ttf",
        url: `${GF_OFL}/dmserifdisplay/DMSerifDisplay-Regular.ttf`,
        sha256: "8cc3643535edf039aa5d95440a8542735e9197e4f4b8d9303e980fefbf5ab616",
      },
      {
        filename: "DMSerifDisplay-Italic.ttf",
        url: `${GF_OFL}/dmserifdisplay/DMSerifDisplay-Italic.ttf`,
        sha256: "df74c0ac387baeaeb0fe4f2324e1668e6a3ed8c09cd9796fe162c71753e19e45",
      },
    ],
  },
  {
    family: "Cormorant Garamond",
    role: "editorial_serif",
    styleHint: "Razor-sharp classical display serif for poetic emphasis and quiet luxury.",
    license: "OFL-1.1",
    files: [
      {
        filename: "CormorantGaramond[wght].ttf",
        url: `${GF_OFL}/cormorantgaramond/CormorantGaramond%5Bwght%5D.ttf`,
        sha256: "b20b7d9626dd956b2c5e558692ad328b1f19e3275e2782db4fa07670d83f35e0",
      },
      {
        filename: "CormorantGaramond-Italic[wght].ttf",
        url: `${GF_OFL}/cormorantgaramond/CormorantGaramond-Italic%5Bwght%5D.ttf`,
        sha256: "0f48ea6abb2084537854f7174c470991a463b13036309e3b50a81511611c530d",
      },
    ],
  },
  {
    family: "Bodoni Moda",
    role: "editorial_serif",
    styleHint: "Sharp optical-size Bodoni revival for luxury fashion, finance, and high-contrast hero words.",
    license: "OFL-1.1",
    files: [
      {
        filename: "BodoniModa[opsz,wght].ttf",
        url: `${GF_OFL}/bodonimoda/BodoniModa%5Bopsz%2Cwght%5D.ttf`,
        sha256: "550f5e34ee0a828d7941b1fe9bc58b34e5260d3f33a61532e6d0a0114e79a5cf",
      },
      {
        filename: "BodoniModa-Italic[opsz,wght].ttf",
        url: `${GF_OFL}/bodonimoda/BodoniModa-Italic%5Bopsz%2Cwght%5D.ttf`,
        sha256: "dfff1619f8f6871c6372f8855b67211f9a73b4e93d45aca868cd8f46a48622de",
      },
    ],
  },
  {
    family: "Cinzel",
    role: "editorial_serif",
    styleHint: "Classical Roman inscription serif for authoritative chapter cards and titles.",
    license: "OFL-1.1",
    files: [
      {
        filename: "Cinzel[wght].ttf",
        url: `${GF_OFL}/cinzel/Cinzel%5Bwght%5D.ttf`,
        sha256: "f4d83d34d1f6c741193e4acf4b3dff9531e5a67b6aa65228d00a7db72a4e0f34",
      },
    ],
  },
];

/**
 * Valid static/variable Inter Display binaries verified inside the optional local font archive (`--from-zip`),
 * extracted locally when that archive is supplied while keeping container builds compact with `Inter[opsz,wght].ttf`.
 */
export const SONY_FONT_ZIP_EXTRAS: readonly SonyFontZipExtra[] = [
  {
    family: "Inter",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterVariable.ttf",
    zipPath: "2026_free/inter/InterVariable.ttf",
    sha256: "4989b125924991b90d05b2d16e0e388c48f7d5bb8b30539bbf9c755278d0ccaf",
  },
  {
    family: "Inter",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterVariable-Italic.ttf",
    zipPath: "2026_free/inter/InterVariable-Italic.ttf",
    sha256: "d6f1f6a172d9e588438db9f986fd5cfad7b30f644374080a8a9d4d91e344586f",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-Regular.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-Regular.ttf",
    sha256: "99614bda7ff423aaf470990692dd93613a5971ab4446e4a6d5a83b3d74865074",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-Medium.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-Medium.ttf",
    sha256: "99665c256585aeaab2d06950c2d7715cca8fd7883c2d0e7a421b8b287e1f17de",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-SemiBold.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-SemiBold.ttf",
    sha256: "0310d7a325896129730c6c8cf9a6e0f81ee258bedf77b1ff059b2a7b75f74e02",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-Bold.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-Bold.ttf",
    sha256: "b74c8e0dd744b3347faca4c96bc7b2e32f7d6f62300a79b1d1a99331e44a5bc4",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-ExtraBold.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-ExtraBold.ttf",
    sha256: "776d88313defcd42d33bc43bddcba6fc1e93ee3eaeca1c1ded2eacf2baec9d24",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-Black.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-Black.ttf",
    sha256: "25460b0d5b3afd9764d63cf838f94145af624f8d4c9d20e0f74116be42878b32",
  },
  {
    family: "Inter Display",
    role: "display_sans",
    license: "OFL-1.1",
    filename: "InterDisplay-Italic.ttf",
    zipPath: "2026_free/inter/extras/ttf/InterDisplay-Italic.ttf",
    sha256: "20cf47556669f80d12966d2f5eac5054b7486ce5d076feb744dbe24842e2593b",
  },
];
