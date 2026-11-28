import sqlite3
vid = "7a7ba2e1-955c-407d-9793-d8fcb7392c57"
c = sqlite3.connect("app/gate.db")
c.row_factory = sqlite3.Row
r = c.execute("SELECT otp,status,phone,id FROM vendas WHERE id=?", (vid,)).fetchone()
print(dict(r) if r else "NAO ENCONTRADO")
c.close()
