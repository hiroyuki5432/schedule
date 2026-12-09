"""ログインできなくなったときの、コマンドでのパスワード再設定。

    docker compose exec backend python -m app.reset_password            # ユーザー一覧
    docker compose exec backend python -m app.reset_password <ログインID>  # 再設定（入力は画面に出ない）

画面からは「サイドバーの鍵ボタン」（自分）や「メンバー管理」（管理者が他人）で変えられる。
これはどちらにも入れないとき用。
"""
from __future__ import annotations

import getpass
import sys

from sqlalchemy import select

from app.db import SessionLocal
from app.models import User
from app.security import hash_password


def main(argv: list[str]) -> int:
    with SessionLocal() as db:
        if len(argv) < 2:
            for u in db.execute(select(User).order_by(User.id)).scalars():
                print(f"{u.email}	{u.name}	{u.role}	{'有効' if u.is_active else '凍結'}")
            return 0
        user = db.execute(select(User).where(User.email == argv[1])).scalar_one_or_none()
        if user is None:
            print(f"ログインID「{argv[1]}」は見つかりません", file=sys.stderr)
            return 1
        pw = getpass.getpass("新しいパスワード（8文字以上）: ")
        if len(pw) < 8:
            print("8文字未満です", file=sys.stderr)
            return 1
        if getpass.getpass("もう一度: ") != pw:
            print("一致しません", file=sys.stderr)
            return 1
        user.password_hash = hash_password(pw)
        db.commit()
        print(f"{user.email} のパスワードを変更しました")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
