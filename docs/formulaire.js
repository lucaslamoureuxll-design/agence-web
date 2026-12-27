// Formulaire client en PDF à remplir, et lecture des réponses.
// Chaque case porte le nom du champ de la fiche : « nom », « pages.0 » (une option), « pagesAutre ».
'use strict';
window.Formulaire = (() => {
  const A4 = [595.28, 841.89], M = 44, L = A4[0] - 2 * M, COL = 190, X2 = M + COL + 12, W2 = L - COL - 12;

  async function creer({sections, valeurs, notes, titre, intro, fin, id}) {
    const {PDFDocument, StandardFonts, rgb} = window.PDFLib;
    const pdf = await PDFDocument.create(), form = pdf.getForm();
    const R = await pdf.embedFont(StandardFonts.Helvetica), G = await pdf.embedFont(StandardFonts.HelveticaBold);
    const vert = rgb(.18, .435, .25), encre = rgb(.08, .14, .1), gris = rgb(.3, .37, .33), trait = rgb(.66, .8, .7), fond = rgb(.965, .99, .97);
    pdf.setTitle(titre, {showInWindowTitleBar:true}); pdf.setLanguage('fr-FR'); pdf.setSubject('scalyweb:' + id);
    // Les polices standard ne connaissent que l'alphabet latin : tout autre signe est remplacé.
    const net = s => [...String(s ?? '').normalize('NFC').replace(/[\u202f\u2009]/g, '\u00a0').replace(/\r\n?/g, '\n')].map(c => { if (c === '\n') return c; try { R.encodeText(c); return c; } catch { return c === '\t' ? ' ' : '?'; } }).join('');
    const couper = (t, f, s, w) => net(t).split('\n').flatMap(par => {
      const l = ['']; for (const mot of par.split(' ')) { const e = l.at(-1) ? l.at(-1) + ' ' + mot : mot; if (f.widthOfTextAtSize(e, s) <= w || !l.at(-1)) l[l.length - 1] = e; else l.push(mot); } return l; });
    let page, y;
    const nouvelle = () => { page = pdf.addPage(A4); y = A4[1] - M; };
    const place = h => { if (y - h < M + 14) nouvelle(); };
    const texte = (t, {f = R, s = 9.5, c = encre, x = M, w = L, ap = 6} = {}) => { for (const l of couper(t, f, s, w)) { place(s * 1.35); y -= s * 1.35; page.drawText(l, {x, y:y + s * .3, size:s, font:f, color:c}); } y -= ap; };
    const champ = (nom, val, x, yb, w, h, multi) => {
      const c = form.createTextField(nom); if (multi) c.enableMultiline();
      if (val) c.setText(multi ? net(val) : net(val).replace(/\n/g, ' '));
      c.addToPage(page, {x, y:yb, width:w, height:h, borderColor:trait, borderWidth:.8, backgroundColor:fond, textColor:encre, font:R}); c.setFontSize(10);
    };

    nouvelle();
    texte(titre, {f:G, s:20, c:vert, ap:8});
    for (const t of intro) texte(t, {ap:6});
    sections.forEach(([nomS, champs], i) => {
      place(70); y -= 12; texte(`${i + 1}. ${nomS}`, {f:G, s:13, c:vert, ap:4});
      if (notes[i]) texte(notes[i], {s:9, c:gris, ap:6});
      for (const [k, lib, type, ops, autre] of champs) {
        const v = valeurs[k], lignes = couper(lib, G, 9.5, COL), hl = lignes.length * 13;
        let pos = [], h;
        if (ops) { // cases à cocher, à la suite puis à la ligne
          let cx = 0, cy = 0;
          for (const o of ops) { const lo = couper(o, R, 9.5, W2 - 18), w = 18 + Math.max(...lo.map(t => R.widthOfTextAtSize(t, 9.5))) + 14; if (cx && cx + w - 14 > W2) { cx = 0; cy += 18; } pos.push([o, lo, cx, cy]); cx += w; if (lo.length > 1) { cx = 0; cy += 18 + 12 * (lo.length - 1); } }
          h = pos.at(-1)[3] + 16 + 12 * (pos.at(-1)[1].length - 1) + (autre ? 26 : 0);
        } else h = type === 'long' ? Math.max(44, Math.min(200, 14 + 13 * couper(v, R, 10, W2 - 10).length)) : 21;
        const H = Math.max(h, hl) + 8; place(H);
        lignes.forEach((t, n) => page.drawText(t, {x:M, y:y - 13 - n * 13, size:9.5, font:G, color:encre}));
        if (ops) {
          pos.forEach(([o, lo, cx, cy], n) => {
            const c = form.createCheckBox(`${k}.${n}`); c.addToPage(page, {x:X2 + cx, y:y - 15 - cy, width:11, height:11, borderColor:vert, borderWidth:.8, textColor:vert, backgroundColor:fond});
            if (type === 'plus' ? v?.includes(o) : v === o) c.check();
            lo.forEach((t, q) => page.drawText(t, {x:X2 + cx + 17, y:y - 13 - cy - q * 12, size:9.5, font:R, color:encre}));
          });
          if (autre) { page.drawText('Autre :', {x:X2, y:y - h + 6, size:9.5, font:R, color:encre}); champ(k + 'Autre', valeurs[k + 'Autre'], X2 + 38, y - h, W2 - 38, 20); }
        } else champ(k, v, X2, y - h, W2, h, type === 'long');
        y -= H;
      }
    });
    y -= 10; texte(fin, {s:8.5, c:gris});
    pdf.getPages().forEach((p, i, l) => { const t = `${net(titre)}, page ${i + 1} sur ${l.length}`; p.drawText(t, {x:(A4[0] - R.widthOfTextAtSize(t, 8)) / 2, y:24, size:8, font:R, color:gris}); });
    form.updateFieldAppearances(R);
    return new Blob([await pdf.save({updateFieldAppearances:false})], {type:'application/pdf'});
  }

  // Rend {id, valeurs} avec les seules cases remplies. Erreur « vide » si le PDF n'a pas de cases à lire.
  async function lire(octets, sections) {
    const {PDFDocument, PDFTextField, PDFCheckBox} = window.PDFLib;
    const pdf = await PDFDocument.load(octets, {updateMetadata:false}), form = pdf.getForm();
    const T = new Map(form.getFields().map(f => [f.getName(), f])), valeurs = {};
    const texte = n => { const f = T.get(n); if (!(f instanceof PDFTextField)) return ''; try { return (f.getText() || '').replace(/\r\n?/g, '\n').trim().slice(0, 3000); } catch { return ''; } };
    const coche = n => { const f = T.get(n); return f instanceof PDFCheckBox && f.isChecked(); };
    if (!T.has('nom') || !T.has('activite')) throw new Error('vide');
    for (const [k, , type, ops, autre] of sections.flatMap(s => s[1])) {
      if (ops) { const l = ops.filter((_, n) => coche(`${k}.${n}`)); if (type === 'plus') { if (l.length) valeurs[k] = l; } else if (l.length === 1) valeurs[k] = l[0]; }
      else if (texte(k)) valeurs[k] = texte(k);
      if (autre && texte(k + 'Autre')) valeurs[k + 'Autre'] = texte(k + 'Autre');
    }
    return {id:(pdf.getSubject() || '').match(/^scalyweb:(\w+)$/)?.[1] || '', valeurs};
  }
  return {creer, lire};
})();
