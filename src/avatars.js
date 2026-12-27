// Original pixel art. Each row is the left half of a 16 x 16 drawing, which is mirrored to get the right half.
const COLORS = {
  k: '#10132b', w: '#fff1e8', l: '#c2c3c7', d: '#5f574f', y: '#ffec27', o: '#ffa300', p: '#ff77a8', r: '#ff004d',
  b: '#29adff', g: '#00e436', e: '#008751', h: '#ffccaa', n: '#ab5236', v: '#83769c', u: '#7e2553',
};
const BACKGROUND = '#3d4f86';
const HALF = 8;

const AVATARS = [
  { id: 'robot', name: 'Robot', rows: `
    .......r
    .......l
    ..llllll
    ..llllll
    ..lkkkkk
    r.lkbbkk
    r.lkbbkk
    r.lkkkkk
    ..llllll
    ..llkwkw
    ..llllll
    .....ddd
    ..bbbbbb
    .bbbbbyy
    .b.bbbbb
    .l.bbbbb` },
  { id: 'alien', name: 'Alien', rows: `
    ........
    ....gggg
    ..gggggg
    .ggggggg
    .ggggggg
    .gkkgggg
    .gkkkggg
    .gkwkkgg
    ..gkkkgg
    ..gggggg
    ...ggggg
    ...ggkkk
    ....gggg
    ......gg
    ...vvvvv
    ..vvvvvv` },
  { id: 'ghost', name: 'Ghost', rows: `
    ........
    .....www
    ....wwww
    ...wwwww
    ...wwkww
    ...wwkww
    w..wwkww
    wwwwpwww
    .wwwwwkk
    ...wwwkk
    ...wwwww
    ....wwww
    ....wwww
    .....www
    ......ww
    .......w` },
  { id: 'skull', name: 'Skull', rows: `
    ........
    ...wwwww
    ..wwwwww
    .wwwwwww
    .wwwwwww
    .wkkkkww
    .wkkkkww
    .wkrkkww
    .wwkkwwk
    ..wwwwwk
    ...wwwww
    ....wwww
    ....wkwk
    ....wkwk
    ....llll
    ........` },
  { id: 'cat', name: 'Cat', rows: `
    .o......
    .oo.....
    .opo....
    .oppoooo
    .oooonon
    .oooonon
    .ooooooo
    .oogkooo
    .oogkooo
    nooooowp
    .ooowwww
    noowwwkw
    ..owwwwk
    ...owwww
    ....oooo
    ........` },
  { id: 'fox', name: 'Fox', rows: `
    .k......
    .kn.....
    .nnn....
    .nhnn...
    .nhhnnnn
    .nnnnnnn
    .nnnnnnn
    .nnkknnn
    .nnkknnn
    wwnnnnnn
    wwwwnnnn
    .wwwwwnn
    ..wwwwww
    ...wwwwk
    .....wwk
    ......ww` },
  { id: 'frog', name: 'Frog', rows: `
    ........
    ..eeee..
    .ewwwwe.
    .ewkkwee
    .ewkkwee
    .eewweee
    .eeeeeee
    eeeeeeek
    eeeeeeee
    ekeeeeee
    eekkkkkk
    .eeerrrr
    .ggggggg
    ..gggggg
    ...ggggg
    ........` },
  { id: 'panda', name: 'Panda', rows: `
    ........
    .kkk....
    kkkkwwww
    kkkwwwww
    kkwwwwww
    .wwwwwww
    .wwkkkww
    .wkkkkww
    .wkkwkww
    .wkkkwwk
    .wwwwwwk
    .pwwwkwk
    ..wwwwkw
    ...wwwww
    .....www
    ........` },
  { id: 'penguin', name: 'Penguin', rows: `
    ........
    ....kkkk
    ...kkkkk
    ..kkkkkk
    ..kwwwkk
    ..kwkwww
    ..kwkwwo
    ..kwwwoo
    ..kwwwwo
    .kkkwwww
    .kkkwwww
    kkkwwwww
    kk.wwwww
    ..kwwwww
    ...kwwww
    ...ooo..` },
  { id: 'owl', name: 'Owl', rows: `
    ........
    .n......
    .nn.....
    .nnnnnnn
    .nnwwwnn
    .nwwwwwn
    .nwykkwn
    .nwykkwo
    .nwwwwwo
    .nnwwwno
    .nnnnnnn
    nnnhnhnh
    nnnnhnhn
    nnnhnhnh
    .nnnnnnn
    ....oo..` },
  { id: 'wizard', name: 'Wizard', rows: `
    .......v
    ......vv
    ......vv
    .....vvy
    ....vvyy
    ....vvvy
    ...vvvvv
    .uuuuuuu
    ...hhhhh
    ...hhkhh
    ...hhkhh
    ...wwwhh
    ...wwwww
    ....wwwk
    ....wwww
    ......ww` },
  { id: 'ninja', name: 'Ninja', rows: `
    ........
    ....kkkk
    ...kkkkk
    ..kkkkkk
    ..rrrrrr
    ..rrrrrl
    ..khhhhh
    ..khwkhh
    ..khhhhh
    ..kkkkkk
    ..kkkkkk
    ...kkkkk
    ....kkkk
    ..kkkkkk
    .kkkkrkk
    .kkkkkrr` },
  { id: 'knight', name: 'Knight', rows: `
    .......r
    ......rr
    ......rr
    ....llll
    ...lllll
    ..llllll
    ..llllyy
    ..lkkkky
    ..lkbkky
    ..lllllw
    ..lllklw
    ..lllklw
    ...llklw
    ....llll
    ..dddddd
    .ddddddd` },
  { id: 'pirate', name: 'Pirate', rows: `
    ........
    ....kkkk
    ..kkkkkk
    .kkkkkww
    kkkkkkww
    kkkkkkkw
    kyyyyyyy
    ..nhhhhh
    ..nhkkhh
    ..nhkkhh
    ..nhhhhh
    ..nnnnhh
    ..nnnnnn
    ...nnnrr
    ....nnnn
    ......nn` },
  { id: 'vampire', name: 'Vampire', rows: `
    ........
    ....kkkk
    ...kkkkk
    ..kkkkkk
    ..kklkkk
    ..klllkk
    .lllllll
    .llkklll
    ..lrklll
    ..llllll
    ..llkkkk
    r..lwlll
    rr.lllll
    rrr.llll
    rrkkkwww
    rkkkkkrw` },
  { id: 'astronaut', name: 'Astronaut', rows: `
    ........
    ....wwww
    ..wwwwww
    ..wwllll
    .wwlkkkk
    .wlkbbbk
    rwlkbbkk
    rwlkbkkk
    .wlkkkkk
    .wwlkkkk
    ..wwllll
    ..wwwwww
    ....llll
    ..wwwwww
    .wwowwbr
    .wwowwww` },
  { id: 'octopus', name: 'Octopus', rows: `
    ........
    ....pppp
    ...ppppp
    ..pppppp
    ..pppppp
    ..ppwwpp
    ..ppwkpp
    ..ppwkpp
    ..pppppp
    ..ppppkk
    p..ppppp
    pp.ppppp
    .ppppppp
    ...pp.pp
    .ppp.pp.
    .p...pp.` },
  { id: 'cactus', name: 'Cactus', rows: `
    ......rp
    .....ppp
    ......ee
    .....eeg
    .....eee
    .g...eee
    .e...eke
    .e...eke
    .ee.geee
    .eeeeeek
    ..eeeege
    .....eee
    .....eee
    ...nnnnn
    ....nnnn
    ....nnnn` },
  { id: 'pumpkin', name: 'Pumpkin', rows: `
    ........
    .......e
    ......ee
    ...ooooe
    ..oonooo
    .oonoooo
    .ookoooo
    ookkkooo
    okkkkkok
    oooooooo
    okoooooo
    okkokkok
    .okkkkkk
    .oookkko
    ..oonooo
    ....oooo` },
  { id: 'computer', name: 'Computer', rows: `
    ........
    .hhhhhhh
    .hhhhhhh
    .hkkkkkk
    .hkkkkkk
    .hkkgkkk
    .hkkgkkk
    .hkkkkkk
    .hkgkkkk
    .hkkgggg
    .hkkkkkk
    .hhhhhhh
    ...nnnnn
    .hhhhhhh
    hhlklklk
    hhhhhhhh` },
].map(({ rows, ...avatar }) => ({ ...avatar, rows: rows.trim().split(/\s+/) }));

function drawSvg({ rows }) {
  const pixels = rows.flatMap((half, y) =>
    [...half, ...[...half].reverse()].map((color, x) =>
      (color === '.' ? '' : `<path fill="${COLORS[color]}" d="M${x} ${y}h1v1h-1z"/>`)));
  const size = HALF * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">`
    + `<path fill="${BACKGROUND}" d="M0 0h${size}v${size}H0z"/>${pixels.join('')}</svg>`;
}

const svgs = new Map(AVATARS.map((avatar) => [avatar.id, drawSvg(avatar)]));

/** What the views need to list the avatars. The names are translated when shown. */
export const avatars = AVATARS.map(({ id, name }) => ({ id, name }));
export const isAvatar = (id) => svgs.has(id);
export const avatarSvg = (id) => svgs.get(id);

/** Players who have not chosen an avatar get one that depends on their id, so it never changes by itself. */
export const avatarOf = (player) => (isAvatar(player.avatar) ? player.avatar : avatars[player.id % avatars.length].id);
