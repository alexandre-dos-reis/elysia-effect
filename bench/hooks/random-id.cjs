// GET /users/:id avec un id aléatoire parmi les 10 000 lignes seedées
module.exports = (req) => ({ ...req, path: `/users/${1 + Math.floor(Math.random() * 10000)}` })
