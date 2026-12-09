# Glasscheibe — specifikacija v0.1

Chrome ekstenzija koja anonimizuje tekst **pre** nego što ode u bilo koje polje za unos na webu (LLM četovi, mejl, forme). Prva verzija je namerno minimalna: samo čišćenje i prikaz izmena. Originali se ne vraćaju u odgovor, ništa se ne snima na disk, nema LLM-a unutar ekstenzije.

---

## 1. Cilj i granice

**Radi:**
- detektuje lične podatke u tekstu (nemački i engleski) lokalnim modelom;
- prikazuje šta je uklonjeno (crveno) i čime je zamenjeno (zeleno);
- ubacuje očišćen tekst u polje koje je korisnik izabrao i šalje ga.

**Ne radi u v0.1:**
- vraćanje originalnih vrednosti u odgovor;
- čitanje ili prikaz odgovora sa sajta;
- adaptere za pojedinačne sajtove;
- čuvanje bilo čega na disku, telemetriju, mrežne pozive osim jednokratnog preuzimanja modela;
- slike, fajlove, druge jezike.

**Osnovno pravilo:** neobrađen ili izmenjen-a-neobrađen tekst nikad ne sme da stigne u polje sajta.

---

## 2. Korisnički tok

```
IDLE ──drag──► TARGETING ──drop na polje──► EDITING ──Enter──► REVIEW ──Send──► SENDING ──► IDLE
                    │                          ▲                  │
                    └─drop van polja─► IDLE    └──izmena teksta───┘
```

| Stanje | Šta korisnik vidi | Šta se dešava |
|---|---|---|
| **IDLE** | Malo stakleno polje uvek u **donjem desnom uglu**, natpis „Glasscheibe — drag onto a text field“. Sajt normalno radi (login itd.). | Ništa. |
| **TARGETING** | Staklo prati kursor. Polje za unos ispod kursora dobija diskretan okvir („hvata“). | `elementFromPoint` + traženje editabilnog elementa. |
| **EDITING** | Ploča se raširi preko celog vidljivog dela taba. Sajt iza je blago zatamnjen. Na staklu diskretno „ugravirano“ *Glasscheibe*, označeno mesto za unos. | Korisnik kuca ili lepi. **Shift+Enter** = novi red, **Enter** = obrada. |
| **REVIEW** | Tekst sa označenim izmenama: original crveno precrtan, pored zelena oznaka (`[PERSON_1]`). Dole dugme **Send**. | Ako korisnik promeni bilo šta → dugme Send nestaje, nazad u EDITING dok se ponovo ne obradi. |
| **SENDING** | Kratka animacija. | Ubacivanje u zapamćeno polje + slanje (§6). Ploča se vraća u IDLE (dole desno). |

- Tekst i istorija obrade ostaju vidljivi u ploči **tokom cele sesije** (kad se ponovo raširi, prethodni unosi su iznad, pomereni nagore).
- Ploča se može pomerati po ekranu dok je raširena; posle slanja se uvek vraća dole desno.
- `Esc` vraća ploču u IDLE bez slanja.

---

## 3. Arhitektura (Manifest V3)

```
┌───────────── tab (bilo koji sajt) ─────────────┐
│  content script (all_frames)                    │
│   - drag/drop, target highlight                 │
│   - zapamćen target element                     │
│   - ubacivanje teksta + slanje                  │
│   - montira iframe ►┌───────────────────────┐   │
│                     │ glass.html (iframe)   │   │
│                     │  UI ploče, unos,      │   │
│                     │  prikaz izmena        │   │
│                     └──────────┬────────────┘   │
└────────────────────────────────┼────────────────┘
                                 │ chrome.runtime messaging
                     ┌───────────▼────────────┐
                     │ service worker         │  rutiranje poruka,
                     │                        │  chrome.debugger (§6)
                     └───────────┬────────────┘
                     ┌───────────▼────────────┐
                     │ offscreen document     │  ENGINE: model,
                     │                        │  jedan za sve tabove
                     └────────────────────────┘
```

- **glass.html u iframe-u** (origin ekstenzije): CSS sajta ne može da pokvari ploču, sajt ne može da pročita šta korisnik kuca. Sajt vidi samo konačan, očišćen tekst.
- **Engine u offscreen dokumentu**: model (~300 MB u memoriji) se učitava jednom, ne po tabu.
- **Content script** je tanak: ne vidi sirovi tekst, dobija samo očišćen tekst u trenutku slanja.

**Stack (predlog):** TypeScript, Vite (+ CRXJS ili sličan plugin), `@huggingface/transformers` (transformers.js) ili direktno `onnxruntime-web` (WASM). Bez UI frameworka ili sa vrlo malim (Preact/Svelte) — odluka u implementaciji.

---

## 4. Engine (detekcija)

- **Model:** `bardsai/eu-pii-anonimization-multilang` (XLM-RoBERTa base, Apache-2.0, BIO oznake, 36 klasa, lista u `config.json` → `id2label`). Ima `onnx/model.onnx` i `onnx/model_quantized.onnx` (INT8).
  - **Zadatak za implementaciju:** stranica modela navodi noviju, znatno bolju verziju (v3). Proveriti licencu, ONNX dostupnost i veličinu v3; ako je ok, koristiti nju. Odluku zapisati u `DECISIONS.md`.
  - Početi sa INT8 varijantom; preći na punu samo ako kvalitet na DE/EN test skupu to traži.
- **Preuzimanje:** pri prvom pokretanju sa Hugging Face-a, zatim keš lokalno (Cache API / IndexedDB). Ekran „preuzimanje modela, x%“ u ploči. Posle toga radi bez mreže.
- **Obrada:**
  1. podela teksta na delove koji staju u maksimalnu dužinu modela (granica po rečenici, sa preklapanjem);
  2. token classification → spajanje BIO tokena u raspone (`start`, `end`, `label`, `score`);
  3. prag pouzdanosti (početno 0.5, podesiv u kodu); ispod praga → ne menja se;
  4. zamena unazad (od kraja teksta) da offseti ostanu tačni.
- **Oznake:** `[LABEL_n]`, npr. `[PERSON_1]`, `[EMAIL_2]`. Imena labela izvedena iz `id2label` (bez `B-`/`I-`), mapiranje na kratka imena u jednoj tabeli.
- **Konzistentnost u sesiji:** ista vrednost (normalizovana: trim, case-insensitive) uvek dobija istu oznaku tokom sesije, kroz sve unose. Mapa živi samo u memoriji (§7).
- **Izlaz engina** (jedan objekat): originalni tekst, očišćen tekst, lista raspona sa oznakama. UI crta crveno/zeleno iz liste raspona.

---

## 5. UI detalji

- Staklo: `backdrop-filter: blur()` + blaga bela/siva providnost, tanka svetla ivica, senka — „debelo staklo“. Zatamnjenje sajta: poluprovidni crni sloj ispod ploče.
- „Ugravirano“ *Glasscheibe*: veliki, svetli, jedva vidljiv natpis (npr. `text-shadow` utisnut efekat), ne sme da smeta čitanju.
- IDLE staklo: ~180×64 px, dole desno, 16 px od ivica, kursor `grab`.
- Prikaz izmene: `<del>` crveno za original, odmah posle `<span>` zeleno za oznaku. Hover na oznaku pokazuje tip i pouzdanost.
- Tekst u UI-ju: engleski (nemački kasnije).
- Iframe ploče: `z-index` maksimalan, `pointer-events` samo kad je ploča raširena ili se vuče; u IDLE prima događaje samo samo staklo.

---

## 6. Ubacivanje teksta i slanje

### 6.1 Izbor polja (drop)
Editabilno = `textarea`, `input` (text/search/email/url), element sa `contenteditable="true"` ili `role="textbox"`. Od elementa ispod kursora ide se nagore do prvog editabilnog pretka. Pamti se referenca na element; ako element nestane iz DOM-a (sajt ga ponovo iscrtao), korisniku poruka „target lost — drag again“.

Polja u ugnježdenim iframe-ovima: content script radi u svim frame-ovima (`all_frames`, `match_about_blank`); frame koji sadrži polje preuzima ubacivanje. Testirati posebno (Gmail).

### 6.2 Ubacivanje teksta
1. `textarea`/`input`: native value setter (`HTMLTextAreaElement.prototype.value` setter) + `input` događaj (`bubbles: true`) — da React/Vue vide promenu.
2. `contenteditable` (ProseMirror, Lexical, Quill…): fokus, selekcija na kraj, sintetički `paste` događaj sa `DataTransfer` (`text/plain`). Rezerva: `document.execCommand('insertText')`.
3. Provera: posle ubacivanja tekst polja mora da sadrži očišćen tekst. Ako ne → strategija iz 6.4 (`Input.insertText`).

### 6.3 Slanje — Enter kao primarni način
Želja je da slanje bude **Enter**, jer ga prihvata najviše polja.

**Problem:** događaji koje skripta napravi imaju `isTrusted === false`. Browser ih ne tretira kao ljudski unos (ne pokreće podrazumevane akcije), a mnogi sajtovi ih i eksplicitno ignorišu.

**Premošćavanje:** `chrome.debugger` API (Chrome DevTools Protocol). `Input.dispatchKeyEvent` šalje događaje kroz isti put kao pravi taster, pa su `isTrusted === true` — sajt ih ne razlikuje od ljudskog pritiska.
- Cena: dozvola `debugger` i Chrome pokazuje traku „Glasscheibe started debugging this browser“ dok je debugger prikačen. Prikačiti samo za trenutak slanja i odmah otkačiti.
- Isti mehanizam nudi `Input.insertText` za pouzdano ubacivanje teksta u bilo koji editor.

### 6.4 Lanac pokušaja (redosled podesiv, za testiranje)
1. sintetički Enter (`keydown`/`keypress`/`keyup`, `key: "Enter"`, `code: "Enter"`, `keyCode: 13`);
2. pouzdan Enter preko `chrome.debugger` → `Input.dispatchKeyEvent` (`rawKeyDown`, `char`, `keyUp`);
3. klik na dugme za slanje pored polja: `button[type=submit]` u istoj formi, ili dugme čiji `aria-label`/tekst sadrži „Send“/„Senden“/„Submit“;
4. `form.requestSubmit()` ako je polje u formi;
5. ništa nije uspelo → tekst ostaje u polju, ploča javlja „press Enter to send“.

**Detekcija uspeha** posle svakog koraka (čekanje ~800 ms): polje se ispraznilo ili je zamenjeno, ili je polje uklonjeno iz DOM-a. Ako nema promene → sledeći korak.

U dev modu: log u konzoli koji korak je uspeo na kom sajtu (samo hostname i broj koraka, nikad tekst).

---

## 7. Podaci i privatnost

- Unos, mapa zamena i istorija sesije: **samo u memoriji**, u `chrome.storage.session` (ne piše na disk, briše se zatvaranjem browsera; preživljava osvežavanje stranice).
- Nikakav `localStorage`, `IndexedDB` ili fajl za korisničke podatke. IndexedDB/Cache API samo za fajlove modela.
- Mreža: jedino preuzimanje modela sa Hugging Face-a. Nema telemetrije, nema analitike, nema spoljnih skripti.
- Stroga CSP za stranice ekstenzije (`wasm-unsafe-eval` dozvoljen samo zbog ONNX/WASM).
- Logovi nikad ne sadrže korisnički tekst.

---

## 8. Test plan

**Test sajtovi:** chatgpt.com, claude.ai, gemini.google.com, Gmail (novi mejl), obična HTML stranica sa `textarea` i `contenteditable` (u repo-u, `test/pages/`).

**Za svaki sajt zapisati:** da li drop prepoznaje polje, da li ubacivanje radi, koji korak iz 6.4 šalje poruku.

**Test tekstovi (DE i EN):** imena, adrese, mejlovi, telefoni, IBAN, datumi rođenja, mešani tekst, tekst bez ličnih podataka (ne sme ništa da menja), isto ime ponovljeno više puta (ista oznaka).

---

## 9. Kriterijumi prihvatanja v0.1

1. Na čistoj instalaciji, posle preuzimanja modela, ekstenzija radi bez mreže.
2. Drag staklo → drop na polje na svih pet test sajtova → ploča se raširi.
3. Enter obrađuje tekst za < 2 s za 2 000 znakova na prosečnom laptopu (posle prvog učitavanja modela).
4. Izmene su prikazane crveno/zeleno; isto ime u sesiji uvek ista oznaka.
5. Izmena teksta posle obrade sakriva Send dok se ponovo ne obradi.
6. Send ubacuje **samo** očišćen tekst i šalje ga na bar 4 od 5 test sajtova bez ručnog Enter-a.
7. Posle slanja ploča se vraća dole desno; ponovnim raširenjem prethodni tekst je vidljiv.
8. Zatvaranje browsera briše sve korisničke podatke; na disku nema ničega osim modela.

---

## 10. Predlog strukture repo-a

```
glasscheibe/
  manifest.json
  src/
    content/      # drag, target, insert, send chain
    glass/        # glass.html + UI
    offscreen/    # engine: model load, inference, span merge
    background/   # service worker, messaging, chrome.debugger
    shared/       # tipovi poruka, label mapa
  test/pages/     # lokalne test stranice
  SPEC.md
  DECISIONS.md
```

---

## 11. Otvorena pitanja (za kasnije verzije)

- Vraćanje originala u odgovor (potrebno čitanje odgovora → adapteri po sajtu).
- Regex sloj za stvari koje model propušta (IBAN checksum, API ključevi, lozinke).
- Provera konteksta (može li se osoba prepoznati i bez imena).
- Zaštitni promptovi i dummy upiti (1–2 %) za merenje reakcije.
- Slike i fajlovi.
