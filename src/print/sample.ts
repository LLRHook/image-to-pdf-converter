// Original forms. Draw at twice the logical size for a legible printed copy.
const examples = ['Seed exchange', 'Planting log', 'Harvest notes'];

function drawForm(index: number) {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 1584;
  const c = canvas.getContext('2d', { alpha: false })!;
  c.scale(2, 2);
  const ink = '#21352a';
  const accent = ['#b84120', '#355c93', '#603961'][index]!;
  const wash = ['#f7e5d7', '#e3ecf1', '#f0e6ee'][index]!;
  const fill = (color: string, x: number, y: number, w: number, h: number) => {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  };
  const type = (text: string, x: number, y: number, font = 'bold 11px Arial', color = ink) => {
    c.font = font;
    c.fillStyle = color;
    c.fillText(text, x, y);
  };
  const rule = (y: number) => fill('#9da99d', 36, y, 528, 0.75);
  fill('#fffefa', 0, 0, 600, 792);
  type('FIELD NOTES    /    COMMUNITY GARDEN', 36, 39);
  type('NO.  0' + (index + 1), 517, 39);
  fill(ink, 36, 51, 528, 2);
  fill(wash, 36, 68, 528, 179);
  type(examples[index]!, 55, 143, '45px Georgia', ink);
  type(['Record one variety to share.', 'Track one bed from seed to sprout.', 'Keep the details for next year.'][index]!,
    58, 179, 'italic 18px Georgia');
  type('GROWING SEASON', 58, 222);
  fill(ink, 173, 223, 109, 1);

  // Three ink illustrations. Seed, stem and blossom are drawn with curves.
  function leaf(x: number, y: number, angle: number, size: number, color: string) {
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.scale(size, size);
    c.beginPath();
    c.moveTo(0, 0);
    c.bezierCurveTo(-36, -25, -12, -60, 2, -88);
    c.bezierCurveTo(23, -49, 34, -28, 0, 0);
    c.fillStyle = color;
    c.fill();
    c.beginPath();
    c.moveTo(0, 0);
    c.quadraticCurveTo(1, -33, 2, -60);
    c.strokeStyle = wash;
    c.lineWidth = 2;
    c.stroke();
    c.restore();
  }
  c.lineWidth = 3;
  c.strokeStyle = ink;
  c.beginPath();
  c.moveTo(446, 230);
  c.bezierCurveTo(447, 183, 493, 164, 498, 124);
  c.stroke();
  leaf(456, 196, -0.84, 1.03, ink);
  leaf(457, 195, 1.36, 1.02, '#63805c');
  leaf(485, 159, -0.48, 0.86, '#63805c');
  for (let j = 0; j < 9; j++) {
    c.beginPath();
    const a = j * Math.PI * 2 / 9;
    c.ellipse(502 + Math.cos(a) * 18, 119 + Math.sin(a) * 18, 18, index === 1 ? 5 : 9, a, 0, 2 * Math.PI);
    c.fillStyle = accent;
    c.fill();
  }
  c.beginPath();
  c.arc(502, 119, 12, 0, 2 * Math.PI);
  c.fillStyle = '#f1b449';
  c.fill();

  const fields = [
    ['CROP AND VARIETY', 'SAVED BY', 'COLLECTED', 'LOCATION', 'SEEDS IN PACKET', 'BEST SOWING MONTH'],
    ['BED OR PLOT', 'VARIETY', 'DATE SOWN', 'DEPTH', 'SPACING', 'FIRST SPROUTS'],
    ['CROP AND VARIETY', 'BED OR PLOT', 'PICKED ON', 'AMOUNT', 'FIRST PICK', 'LAST PICK'],
  ][index]!;
  for (const [j, label] of fields.entries()) {
    const x = (j % 2) * 274 + 36;
    const y = Math.floor(j / 2) * 74 + 284;
    type(label, x, y, 'bold 11px Arial', accent);
    fill(ink, x, y + 37, 254, 1);
  }
  type(['Growing advice', 'Observations', 'What to change'][index]!, 36, 523, '26px Georgia');
  for (let i = 0; i < 5; i++) rule(563 + i * 35);
  fill(ink, 36, 736, 528, 2);
  type('GARDEN RECORDS', 36, 759);
  type('DATE', 392, 759);
  fill(ink, 432, 760, 132, 1);
  return canvas;
}

// The only main-thread drawing is the app's own stationery. It also works
// on browsers without OffscreenCanvas. Workers handle every file and PDF.
export async function sampleForms() {
  const forms = [];
  for (const [i, label] of examples.entries()) {
    const canvas = drawForm(i);
    const preview = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Cannot preview this form.')));
    });
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    forms.push({ label, preview, pixels });
  }
  return forms;
}
