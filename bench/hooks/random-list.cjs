// GET /users?limit=50&offset=random
module.exports = (req) => ({ ...req, path: `/users?limit=50&offset=${Math.floor(Math.random() * 9950)}` })
