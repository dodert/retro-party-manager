const points = (name, platform) => ({ name, platform, type: 'points' });
const position = (name, platform, maxPlayers) => ({ name, platform, type: 'position', maxPlayers });

/** Real games offered as test data. Both types alternate so that a short list has some of each. */
export const SAMPLE_GAMES = [
  points('Pac-Man', 'Arcade'),
  position('Super Smash Bros.', 'Nintendo 64', 4),
  points('Tetris', 'Game Boy'),
  position('Street Fighter II', 'Super Nintendo', 2),
  points('Donkey Kong', 'Arcade'),
  position('Mario Kart 64', 'Nintendo 64', 4),
  points('Space Invaders', 'Arcade'),
  position('Tekken 3', 'PlayStation', 2),
  points('Galaga', 'Arcade'),
  position('Super Bomberman', 'Super Nintendo', 4),
  points('Asteroids', 'Arcade'),
  position('Mortal Kombat II', 'Mega Drive', 2),
  points('Frogger', 'Arcade'),
  position('GoldenEye 007', 'Nintendo 64', 4),
  points('Bubble Bobble', 'Arcade'),
  position('Pong', 'Arcade', 2),
  points('Centipede', 'Arcade'),
  position('Crash Team Racing', 'PlayStation', 4),
  points('Dig Dug', 'Arcade'),
  position('Windjammers', 'Neo Geo', 2),
];
