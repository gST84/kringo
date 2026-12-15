# Kringo Gebouw – hoe het tekenen werkt

Technische uitleg van de tekenmodule van Kringo Gebouw (`src/building/`): het datamodel, de coördinaten, elk tekengereedschap, het snappen, de muurhoeken, de ruimtedetectie, de beperkingen (constraints) en het tekenen naar SVG. Bedoeld voor wie een ander programma bouwt dat dezelfde tekeningen wil begrijpen, maken of nabootsen.

Bronbestanden waar alles staat:

| Bestand | Inhoud |
|---|---|
| `src/building/model.js` | Datamodel, nieuwe verdieping, muurgeometrie (`wallGeom`, `projectOnWall`, `nearestWall`), meubels / daken / kasten |
| `src/building/editor.js` | De tekeneditor: gereedschappen, muisklikken, snappen, slepen, toetsen |
| `src/building/render.js` | Tekenen naar SVG: muren met verstekhoeken, openingen, trappen, daken, maatlijnen |
| `src/building/rooms.js` | Ruimtes: omtrek zoeken tussen de muren (flood fill), hoeken die aan muren hangen |
| `src/building/constraints.js` | Muurbeperkingen (horizontaal / verticaal / hoek / vaste lengte) en de oplosser |

---

## 1. Coördinaten en eenheden

- **Alles in het plan staat in centimeter**, als getallen met hoogstens 2 decimalen (`r2(x) = Math.round(x*100)/100`).
- De x-as loopt naar rechts en **de y-as naar beneden** (schermcoördinaten, zoals in SVG).
- Hoeken in graden lopen **met de klok mee** (`rot`). De richting van een muurbeperking (`cdir`) is de uitzondering: die telt tegen de klok in, zoals in de wiskunde.
- Het plan wordt op een A3-blad getekend op schaal `building.scale` (standaard 1:50):
  - blad-mm per plan-cm: `k = 10 / scale` (bij 1:50 is 1 cm in het plan 0,2 mm op papier);
  - plan-punt (0, 0) ligt op blad-positie `PLAN_ORIGIN` (linksboven in het tekenkader + 10 mm);
  - van muis naar plan: `planX = (svgX − PLAN_ORIGIN.x) / k`.
- Het raster heet `building.grid` en is standaard 5 cm.

## 2. Datamodel

Een project bevat `project.building`. Het gebouw heeft een lijst verdiepingen; elke verdieping is een vlakke tekening:

```js
building = {
  scale: 50, grid: 5,
  floors: [ floor, … ],          // volgorde = van onder naar boven (index 0 = gelijkvloers)
  plans: [ { id, floor, disc } ], // installatieplannen (overlays) per verdieping: elec, water, cv, vv, vent, drain
  boards, rcds, circuits, …       // elektrische verdeling (niet nodig om te tekenen)
}

floor = {
  id, name,
  walls:    [],  // muren (ook gebogen muren en ruimtescheidingen)
  openings: [],  // deuren, ramen, … altijd in een muur
  stairs:   [],  // "dozen": trappen, maar ook kasten, daken, meubels, vloerdoorvoeren
  rooms:    [],  // ruimtes
  texts:    [],  // losse teksten (ruimtenamen van vroeger, opmerkingen)
  dims:     [],  // maatlijnen
  shapes:   [],  // gekleurde vlakken, lijnen, pijlen, tekstballonnen, vloerverwarmingsbuizen
  symbols:  [],  // installatiesymbolen (stopcontact, lamp, radiator …)
  links:    [],  // koppelingen tussen symbolen (schakelaar → lamp)
  bg: null,      // achtergrondafbeelding / PDF { image, x, y, w, h, opacity }
}
```

Elk element heeft een unieke `id` (prefix + willekeurige tekst, bv. `w…` voor muren en `o…` voor openingen).

### 2.1 Muur

```js
{ id, x1, y1, x2, y2,          // hartlijn van begin- naar eindpunt (cm)
  t: 30,                        // dikte (cm); de muur ligt symmetrisch rond de hartlijn
  kind: 'outer' | 'inner' | 'divider',
  cx, cy,                       // optioneel: een punt op de boog → gebogen muur (cirkelboog door 3 punten)
  cdir: 'h' | 'v' | <graden>,   // optioneel: richtingsbeperking
  clen: <cm>,                   // optioneel: vaste lengte
  hl: { profile }               // optioneel: opbouwprofiel voor warmteverlies
}
```

- **De normaal** van een rechte muur is `u = (x2−x1, y2−y1)/len` met `n = (−u.y, u.x)`. De kant `+n` heet "plus" en de kant `−n` heet "minus". Een gesloten ruimte die je met de klok mee tekent, heeft binnen dus de `+n`-kant.
- **Gebogen muur:** de boog gaat door (x1, y1), (cx, cy) en (x2, y2). `wallGeom(w)` berekent het middelpunt, de straal, de beginhoek, de draairichting en de booglengte. `at(t)` geeft het punt op t cm langs de hartlijn, met zijn raaklijn u en normaal n.
- **Ruimtescheiding** (`kind: 'divider'`, t = 1): een stippellijn die alleen ruimtes begrenst. Ze krijgt geen openingen, en kabels en lucht gaan er "door".
- **Muren hangen samen via gedeelde eindpunten.** Twee muren zijn verbonden als een eindpunt op ≤ 0,01 cm van elkaar ligt. Er is geen aparte "knoop"-structuur.
- **T-aansluiting:** een eindpunt dat op de hartlijn van een andere muur ligt, tussen diens uiteinden.
- Muren zonder lengte (< 1 cm) worden automatisch verwijderd (`dropZeroWalls`), samen met hun openingen.

### 2.2 Opening (deur, raam, …)

```js
{ id, wall: <muur-id>,
  pos: 250,          // middelpunt, in cm langs de hartlijn vanaf het beginpunt van de muur
  width: 83,         // breedte langs de muur
  height: 210,       // hoogte (voor warmteverlies)
  type: 'door' | 'door2' | 'window' | 'slide' | 'garage' | 'passage',
  side: 1 | -1,      // naar welke kant de deur opendraait (+n of −n)
  hinge: 'l' | 'r',  // scharnier aan het begin (l) of het einde (r) van de opening
  leaf: false,       // deuropening zonder deurblad
  media: 'cv'        // alleen voor passage: elec | cv | water | drain | vent
}
```

Standaardmaten (`OPENING_TYPES`):

| Type | Breedte | Hoogte |
|---|---|---|
| deur | 83 | 210 |
| dubbele deur | 150 | 210 |
| raam | 120 | 140 |
| schuifraam / -deur | 240 | 210 |
| garagepoort | 250 | 215 |
| muurdoorvoer | 20 | – |

Een opening heeft geen eigen coördinaten. Ze schuift mee met de muur, want haar positie is altijd `wallGeom(muur).at(pos)`.

### 2.3 Dozen in `floor.stairs`

Alles wat een rechthoek met handvatten en een rotatie is, staat in `floor.stairs`. Het veld `kind` bepaalt wat het is:

```js
{ id, kind, x, y, w, h, rot }   // (x, y) = hoek; rot = graden met de klok mee rond die hoek
```

| kind | Wat | Extra velden |
|---|---|---|
| *(leeg)* | Rechte trap | `steps`, `link` (`'none'` / `'down'` = niet doortrekken naar boven) |
| `quarter` | Kwartdraaitrap | `b` (breedte van de traparm), `steps` |
| `spiral` | Wenteltrap | geen w/h maar `x, y` = middelpunt, `r`, `turn` (360), `dir` (±1), `steps` |
| `tall`, `counter` | Hoge kast, aanrecht | w = lengte langs de muur, h = diepte |
| `flat` | Plat dak | `slope` (%), `label` |
| `pitched` | Schuin dak | `roof`: `gable` (zadeldak) / `hip` (schilddak) / `mono` (lessenaarsdak), `pitch` (°) |
| `bed1`, `bed2`, `sofa`, `table`, `wc`, `bath`, `shower`, … | Meubels en sanitair (`FURNITURE`) | standaardmaat in `FURNITURE`; de voorkant is de onderrand |
| `floorpass` | Vloerdoorvoer naar de verdieping erboven | `media` |

Het middelpunt van een gedraaide doos (`boxCentre`) is:
`(x + w/2·cos a − h/2·sin a, y + w/2·sin a + h/2·cos a)`.

Draaien met R gaat rond het middelpunt, behalve bij de wenteltrap (`rotateStair`). Een trap van de verdieping eronder wordt op de verdieping erboven als gestippeld trapgat getoond (`stairsFromBelow`), tenzij `link` dat verbiedt.

### 2.4 Ruimte

```js
{ id, name, preset: 'normal' | 'bath' | 'kitchen' | …,
  seed: [x, y],               // manier 1: een klikpunt; de omtrek wordt tussen de muren gezocht
  pts: [ corner, … ],         // manier 2: zelf getekende hoeken
  lx, ly,                     // optioneel: positie van het label
  infl, color, vent, hl, …    // eigenschappen (uitwendige invloeden AREI, ventilatie, warmteverlies)
}
```

Een hoekpunt in `pts` kan vrij zijn (`{x, y}`) of aan de muren hangen, zodat het mee verschuift (`cornerPoint`):

- `{w, end: 0|1, side: ±1}`: de hoek van het muurvlak aan het einde van muur w;
- `{w, side, w2, side2}`: het snijpunt van twee muurvlakken, bijvoorbeeld waar een binnenmuur een buitenmuur raakt;
- `{w, side, t}`: een punt op het vlak van muur w, t cm langs de muur.

`x` en `y` worden altijd mee bewaard, als terugval wanneer de muur verdwijnt.

### 2.5 Maatlijn, vormen, tekst, symbolen

```js
dim    = { id, x1, y1, x2, y2, off }   // off = afstand van de maatlijn tot de gemeten punten, langs de normaal
shape  = { id, type: 'area' | 'line' | 'callout' | 'pipe' | 'duct', pts: [[x, y], …], color, width, fill, arrow, text, plan }
duct   = { …shape, type: 'duct', dia: 125, kind: 'T' | 'A' | 'ODA' | 'EHA', name, vert, flow, label }  // ventilatieleiding (src/building/ducts.js)
text   = { id, x, y, text, size }       // size in blad-mm
symbol = { id, sym: 'arei/socket', x, y, rot, circuit, n, props, disc, pts }  // pts: LED-strip als lijn
link   = { id, a: <symbool-id>, b: <symbool-id> }
```

Een maatlijn, vorm of tekst met een `plan`-veld hoort bij één installatieplan en is alleen daar zichtbaar.

---

## 3. Gereedschappen: wat een klik doet

De editor heeft een huidig gereedschap (`tool`). Elke muisklik wordt eerst gesnapt (§4) en dan aan het gereedschap gegeven. Escape breekt af, Enter of dubbelklik beëindigt een lijn of veelhoek, en Backspace haalt het laatste punt weg.

### Muur (W)

1. De eerste klik zet een startpunt (`chain`).
2. Elke volgende klik maakt een muur van het vorige punt naar het nieuwe punt, met de gekozen dikte (standaard 30) en soort. Het nieuwe punt wordt het startpunt van de volgende muur, dus muren worden aaneengeschakeld.
3. Is een nieuwe muur precies horizontaal of verticaal (y1 = y2 of x1 = x2), dan krijgt ze meteen `cdir: 'h'` of `'v'`. Dat gebeurt tenzij `building.autoCons === false`.
4. De ketting stopt in drie gevallen:
   - het eindpunt valt samen met een eindpunt van een bestaande muur (de ruimte is dicht);
   - je klikt opnieuw op het laatste punt;
   - je drukt Escape of dubbelklikt.
5. **Lengte intypen:** typ tijdens het tekenen een getal (bv. `385` of `3,85`) en druk Enter. De muur krijgt dan die lengte in de richting van de muis. Ligt die richting op 5° van horizontaal, verticaal of 45°, dan wordt ze exact die hoek.

### Gebogen muur (A)

Drie klikken: beginpunt, eindpunt en een punt op de boog. Ligt dat derde punt op minder dan 1 cm van de rechte, dan wordt het een rechte muur.

### Opening (D = deur, N = raam, …)

Er is geen klik in de ruimte nodig. Bij elke muisbeweging zoekt de editor de dichtstbijzijnde muur binnen 50 cm (`nearestWall`):

- `pos` = de projectie van de muis op de hartlijn, afgerond op het raster en begrensd zodat de opening volledig in de muur past;
- `width` = de standaardbreedte, maar nooit langer dan de muur;
- `side` = de kant van de muur waar de muis staat (bepaalt naar waar de deur opendraait).

Een klik plaatst de opening. Ruimtescheidingen worden overgeslagen.

### Trap, kast, dak, meubel, vloerdoorvoer

Je sleept een rechthoek. Een gewone klik (rechthoek kleiner dan 20 cm) geeft een standaardmaat:

| Soort | Standaardmaat bij een klik |
|---|---|
| Rechte trap | 100 × 300; aantal treden = lengte / 25. Is de gesleepte rechthoek breder dan hoog, dan wordt hij 90° gedraaid, zodat de trap altijd in de lengte loopt |
| Kwartdraaitrap | 250 × 250 |
| Wenteltrap | Je sleept vanaf het middelpunt; de afstand is de straal (standaard 100) |
| Dak | 400 × 300; een schuin dak start als zadeldak van 35°, een plat dak met 2 % helling |
| Kast | 60 × 60 (hoge kast) of 240 × 60 (aanrecht) |
| Meubel | De maat uit `FURNITURE`, gecentreerd op de klik |
| Vloerdoorvoer | 40 × 40 |

Na het plaatsen gaat de editor terug naar Selecteren, met het nieuwe element geselecteerd.

### Ruimte

- **Ruimte (klik):** klik binnen een gesloten gebied tussen muren. Het klikpunt wordt `seed`; de omtrek wordt telkens opnieuw berekend (§6). Is het gebied niet gesloten, dan verschijnt een melding.
- **Ruimte (hoeken):** klik de hoeken één voor één. Elke hoek snapt op muurhoeken of muurvlakken en onthoudt daarvan een verwijzing (§2.4). De veelhoek sluit met een klik op het eerste punt, met Enter of met een dubbelklik.

### Maatlijn (M)

Drie klikken: twee meetpunten (die snappen op muurhoeken en de dagkanten van openingen), en dan de plaats van de maatlijn. `off` is de afstand van de derde klik tot de lijn tussen de meetpunten, langs de normaal.

### Vlak, lijn, pijl, LED-strip, buis

Punt per punt klikken. Een vlak sluit met een klik op het eerste punt; een lijn eindigt met Enter, een dubbelklik of een rechtermuisklik. Bij vloerverwarmingsbuizen snapt elk punt op het legraster van de ruimte en loopt het haaks op het vorige punt.

### Ventilatieleiding (op een ventilatieplan)

Punt per punt, net als een lijn. Elk punt snapt (`ductSnap`) eerst op een ventilatiesymbool, het midden van een vloerdoorvoer ventilatie (van deze verdieping of van die eronder) of een punt van een andere leiding; anders op het raster, bijna recht → recht, of halverwege een andere leiding (aftakking).

- Leidingen vormen een netwerk (`ductNetwork`): punten die samenvallen (0,5 cm), punten halverwege een segment, symbolen binnen hun straal, en vloerdoorvoeren die een punt op deze verdieping met een punt op de verdieping erboven verbinden.
- Lengte (`ductLength`) = horizontale lengte + `vert` + per uiteinde in een doorvoer van deze verdieping de verdiepingshoogte (plafondhoogte + 30 cm). Een leiding die boven uit de doorvoer komt, telt die hoogte niet nog eens.
- Debiet: per segment wordt het segment weggenomen; de kant zonder unit levert de som van de ventieldebieten (uit `ventRows`). Het debiet van de leiding is dat van haar drukste segment. Luchtsnelheid = debiet / (π·d²/4).

### Tekst, tekstballon, symbool

- **Tekst:** één klik, daarna een dialoog voor de tekst.
- **Tekstballon:** eerst het punt waar de ballon naar wijst, dan de plaats van de ballon.
- **Symbool:** één klik. Is het een wandsymbool (`def.wall`, bv. een stopcontact), dan zoekt de editor de dichtstbijzijnde muur binnen 60 cm. Het symbool komt 3 mm (op papier) vóór het muurvlak, en de rotatie wordt zo gekozen dat het van de muur af wijst.

### Achtergrond en schaal

Laad een afbeelding of PDF als achtergrond (`floor.bg`). Met het gereedschap Schaal bepalen klik je twee punten en geef je de echte afstand op. De achtergrond wordt dan rond het eerste punt geschaald met de factor `echt / gemeten`.

---

## 4. Snappen

Snappen gebeurt in deze volgorde (`snapPoint`). Wie Alt ingedrukt houdt, snapt nergens op en krijgt alleen afronding op 0,01 cm.

1. **Maatlijn:** de hoeken van de muurpolygonen en de dagkanten van openingen, binnen 10 schermpixels.
2. **Eindpunten van muren**, binnen 10 schermpixels. Zo sluiten muren exact op elkaar aan.
3. **Bij vlak en lijn:** de punten van bestaande vormen en het eerste punt van de vorm die je aan het tekenen bent.
4. **Het raster:** `round(x / grid) * grid`.
5. **Bijna recht** (ten opzichte van het vorige punt): is de afwijking kleiner dan 14 % (ongeveer 8°), dan wordt x of y gelijkgezet aan die van het vorige punt.
6. **Op een bestaande muur** (T-aansluiting): ligt het punt op minder dan 10 px van de hartlijn van een muur, tussen diens uiteinden, dan komt het exact op die hartlijn.

Bij ruimtehoeken (`roomSnap`, `outlineSnap`) gelden andere regels:

- eerst het eerste punt van de veelhoek, om hem te sluiten;
- dan de **hoeken van de muuromtrek**: de vlakhoeken aan het einde van elke muur en de snijpunten van twee muurvlakken (alleen als dat punt echt op de rand tussen muur en vrije ruimte ligt);
- dan een punt **op een muurvlak**;
- en anders het gewone snappen hierboven.

---

## 5. Muren tekenen: hoeken en polygonen

Een muur wordt getekend als een polygoon (`wallPolygon`). Voor elk uiteinde bepaalt `wallEnd` de twee vlakpunten (plus- en minkant):

| Situatie aan het uiteinde | Resultaat |
|---|---|
| Vrij uiteinde (geen andere muur) | Recht afgesneden: `P ± n·t/2` |
| Precies één andere muur | **Verstek:** het linkervlak van deze muur wordt gesneden met het rechtervlak van de andere, en omgekeerd. Zo sluiten muren van verschillende dikte netjes aan, ook recht op gebogen. Liggen ze (bijna) in elkaar verlengde, of is de hoek zo scherp dat het snijpunt verder dan 4× de halve dikte ligt, dan blijft het recht afgesneden. |
| Drie of meer muren | Elke muur loopt t/2 voorbij het punt door (vierkante verlenging), zodat de knoop dicht is |

Ruimtescheidingen tellen bij deze berekening niet mee voor gewone muren, en omgekeerd.

- **Rechte muur:** de polygoon is `[s0.plus, s1.plus, s1.minus, s0.minus]`.
- **Gebogen muur:** beide vlakken worden als polylijn bemonsterd (een stap per 3,75° boog, `wallPath`), en de eindpunten worden vervangen door de verstekpunten.

In het SVG worden alle muurpolygonen gevuld en omlijnd. Openingen worden erover getekend:

- een witte "gap"-polygoon die het muurstuk wegvlakt;
- twee dagkantlijnen;
- daarna het symbool van het type:

| Type | Symbool |
|---|---|
| Deur | Deurblad van lengte `width` haaks op de muur, aan de scharnierkant op het vlak van `side`, plus een gestippelde boog |
| Dubbele deur | Twee halve deurbladen |
| Raam | Twee lijnen op ±¼ van de dikte en een dunne lijn op het vlak |
| Schuifraam / -deur | Twee overlappende verschoven lijnen |
| Garagepoort | Een dikke lijn op de hartlijn en een gestippelde rechthoek binnen |
| Muurdoorvoer | Een gekleurde band dwars door de muur; de muur blijft staan |

---

## 6. Ruimtes vinden tussen de muren

`roomPolygon(floor, room)`:

- **met `pts`:** elke hoek omzetten met `cornerPoint`, klaar;
- **met `seed`:** `traceRoom`. Het resultaat wordt in een cache bewaard, met als sleutel het klikpunt en de geometrie van alle muren.

`traceRoom`:

1. Neem alle muurpolygonen. Ruimtescheidingen krijgen een dikte van 5 cm, zodat de vulling er niet doorlekt.
2. Leg een **raster van 2,5 cm** over het geheel en markeer elke cel waarvan het middelpunt in een muur ligt.
3. Doe een **flood fill** vanaf het klikpunt. Bereikt de vulling de rand van het raster, dan is de ruimte niet gesloten en is het resultaat `null`.
4. Volg de **randen** van het gevulde gebied: elke celrand met ruimte aan de ene kant en geen ruimte aan de andere. Keten ze tot lussen en neem de langste lus (een kolom midden in de kamer geeft een binnenlus, die genegeerd wordt).
5. Leg punten langs een ruimtescheiding op de lijn zelf.
6. **Vereenvoudig** met Douglas–Peucker (tolerantie 3 cm), zodat het trapje van het raster rechte lijnen wordt.
7. **Trek elke hoek naar de echte hoek van de muuromtrek** die binnen 6,25 cm ligt (`outlineSnap`). Dat is een vlakhoek aan het einde van een muur, of het snijpunt van twee muurvlakken, bijvoorbeeld waar een binnenmuur met een T-aansluiting op een buitenmuur eindigt. Bij een ruimtescheiding wordt het het snijpunt van de lijn met het muurvlak.

Het resultaat is de **binnenomtrek**, langs de muurvlakken. De oppervlakte is `polygonArea(pts) / 10000` in m².

`roomAt(floor, x, y)` (in `heating.js`) geeft de ruimte op een punt. Liggen er meerdere ruimtes over dat punt, dan wint de kleinste (gemeten met de omhullende rechthoek).

---

## 7. Bewerken: slepen en handvatten

Een geselecteerd element krijgt handvatten. Hun sleutels zijn `TYPE:id:welke`:

| Handvat | Wat slepen doet |
|---|---|
| `WH:id:1` / `WH:id:2` | Muurpunt verplaatsen. Alle muren met een eindpunt op hetzelfde punt gaan mee, zodat de hoek dicht blijft. Muren die met een T op deze muur aansluiten, behouden hun afstand tot het vaste uiteinde. |
| `WH:id:3` | Boogpunt van een muur. Komt het binnen 1 cm van de rechte, dan wordt de muur weer recht. |
| `WH:id:4` | Muur evenwijdig verschuiven. Alleen de afstand dwars op de muur telt, afgerond op het raster. Aansluitende hoeken en T-aansluitingen schuiven mee. |
| `OH:id:1/2` | Linker of rechter dagkant van een opening. Minimale breedte 10 cm. |
| `SH:id:w/h/r` | Breedte, diepte of straal van een doos |
| `RH:id:i` | Hoek i van een getekende ruimte (snapt zoals `roomSnap`) |
| `PH:id:i` | Punt i van een vorm |
| `DH:id:1/2/3` | Meetpunt 1 of 2, of de afstand van de maatlijn |

Een element in zijn geheel slepen verschuift het met een veelvoud van het raster. Een opening schuift alleen langs haar muur. Muren waarvan beide uiteinden geselecteerd zijn, schuiven volledig mee; muren die maar met één uiteinde aan de selectie hangen, rekken mee (`attached`).

Elke wijziging gaat via `app.mutate(fn)` of via `app.checkpoint()` aan het begin van een sleepbeweging. Zo werken ongedaan maken en opnieuw doen (undo/redo) op een kopie van het hele project.

---

## 8. Beperkingen (constraints)

Een rechte muur kan vastgezet worden:

- `cdir: 'h'`: horizontaal;
- `cdir: 'v'`: verticaal;
- `cdir: 30`: onder 30°, tegen de klok in;
- `clen: 385`: lengte 385 cm.

Na elke bewerking zoekt `solveWalls` de kleinste verplaatsing van de muurpunten waarbij alle beperkingen weer kloppen:

1. Voor de bewerking wordt de **topologie** vastgelegd (`wallTopology`):
   - knopen = eindpunten die samenvallen;
   - T-aansluitingen = een knoop die op een rechte muur ligt.
2. De punten die de gebruiker zelf heeft verplaatst, zijn **vast** (`pins`).
3. **Iteratief projecteren** (zoals position-based dynamics), tot 2000 rondes, tot de grootste fout kleiner is dan 0,005 cm:
   - richting: schuif beide uiteinden langs de normaal van de vaste richting tot hun verschil daarlangs 0 is;
   - lengte: schuif beide uiteinden langs de muur tot de lengte klopt;
   - T-aansluiting: schuif het punt en de muur naar elkaar toe.

   Een vast punt beweegt niet; de vrije punten delen de correctie.
4. Blijft de fout groter dan 0,5 cm, dan is het onmogelijk. De bewerking wordt teruggedraaid en de muur die in de weg zat, wordt aangeduid.
5. Tot slot krijgen punten die via H-muren verbonden zijn exact dezelfde y, en via V-muren dezelfde x.

---

## 9. Verdiepingen

- `floors[i]` ligt boven `floors[i−1]`. Er is geen verschuiving tussen verdiepingen: hetzelfde (x, y) is dezelfde plaats.
- De verdieping eronder kan doorschijnend getoond worden als hulp bij het tekenen.
- Trappen en vloerdoorvoeren van de verdieping eronder verschijnen gestippeld op de verdieping erboven.
- Een dak staat als doos op de verdieping waar het de bovenkant van vormt. Voor het warmteverlies wordt onder een dak gezocht op die verdieping en alle hogere.

## 10. Installatieplannen

Een installatieplan (`building.plans`) is een overlay van één discipline op een verdieping. Daar is de bouwtekening vergrendeld; je ziet alleen de symbolen, doorvoeren, maatlijnen en vormen van dat type. Gereedschappen hebben een `on`-veld in `PLAN_PALETTE`:

- `base`: alleen op de plattegrond;
- een discipline (bv. `elec`): alleen op plannen van dat type;
- geen `on`: overal.

---

## 11. Voorbeeld: twee kamers

Een huis van 6 × 4 m (hartlijnen) met buitenmuren van 30 cm, een binnenmuur van 14 cm in het midden, een voordeur en een raam:

```json
{
  "scale": 50, "grid": 5,
  "floors": [{
    "id": "f1", "name": "Gelijkvloers",
    "walls": [
      { "id": "w1", "x1": 0,   "y1": 0,   "x2": 600, "y2": 0,   "t": 30, "kind": "outer", "cdir": "h" },
      { "id": "w2", "x1": 600, "y1": 0,   "x2": 600, "y2": 400, "t": 30, "kind": "outer", "cdir": "v" },
      { "id": "w3", "x1": 600, "y1": 400, "x2": 0,   "y2": 400, "t": 30, "kind": "outer", "cdir": "h" },
      { "id": "w4", "x1": 0,   "y1": 400, "x2": 0,   "y2": 0,   "t": 30, "kind": "outer", "cdir": "v" },
      { "id": "w5", "x1": 300, "y1": 0,   "x2": 300, "y2": 400, "t": 14, "kind": "inner", "cdir": "v" }
    ],
    "openings": [
      { "id": "o1", "wall": "w3", "pos": 150, "width": 93,  "height": 215, "type": "door",   "side": 1, "hinge": "l" },
      { "id": "o2", "wall": "w1", "pos": 450, "width": 120, "height": 140, "type": "window", "side": 1, "hinge": "l" },
      { "id": "o3", "wall": "w5", "pos": 200, "width": 83,  "height": 210, "type": "door",   "side": 1, "hinge": "r" }
    ],
    "rooms": [
      { "id": "r1", "name": "Living",  "preset": "normal",  "seed": [150, 200] },
      { "id": "r2", "name": "Keuken",  "preset": "kitchen", "seed": [450, 200] }
    ],
    "stairs": [], "texts": [], "dims": [
      { "id": "d1", "x1": -15, "y1": 0, "x2": 615, "y2": 0, "off": -60 }
    ],
    "shapes": [], "symbols": [], "links": [], "bg": null
  }],
  "plans": []
}
```

Wat de berekeningen hiervan maken:

- **Muur w3** loopt van rechts naar links, dus `u = (−1, 0)` en `n = (0, −1)`. De plus-kant is de binnenkant (y < 400). De voordeur met `side: 1` draait dus naar binnen open.
- **De hoek w1–w2** krijgt een verstek. Het buitenvlak loopt tot (615, −15) en het binnenvlak tot (585, 15).
- **De binnenmuur w5** eindigt midden op w1 en w3: dat zijn T-aansluitingen, geen gedeelde eindpunten. Haar uiteinden zijn dus recht afgesneden op de hartlijn van de buitenmuur en liggen verborgen in die muur.
- **Ruimte r1** wordt met flood fill gevonden. De rasterhoek (292,5, 15) wordt naar het snijpunt van het vlak van w5 (x = 293) en het binnenvlak van w1 (y = 15) getrokken. Resultaat: de rechthoek (15, 15) – (293, 385), dus 2,78 × 3,70 m = 10,29 m².
- **Maatlijn d1** meet de buitenmaat 630 cm, 60 cm boven de gevel.

## 12. Tips voor een ander programma

- Bewaar zoals Kringo alleen de **hartlijnen en diktes**. Bereken vlakken, hoeken en ruimtes telkens opnieuw; dan blijft alles samenhangen wanneer een muur verschuift.
- Laat openingen naar hun muur verwijzen met een afstand langs de muur, niet met losse coördinaten.
- Gebruik voor samenhang **gedeelde eindpunten met een kleine tolerantie** (0,01 cm), en laat het snappen ervoor zorgen dat punten echt samenvallen.
- Ruimtes als raster plus flood fill is robuust: het werkt ook met gebogen muren, scheve hoeken en T-aansluitingen. Kies de celgrootte kleiner dan de dunste muur.
- Rond elke coördinaat af op 0,01 cm voor je ze opslaat. Dat voorkomt drijvende-kommafouten bij het vergelijken van punten.
