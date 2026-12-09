"""Authentication endpoints (Cookie session)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import User
from app.schemas import ChangePasswordRequest, LoginRequest, UserOut
from app.security import current_user, get_user_by_email, hash_password, verify_password

MIN_PASSWORD_LEN = 8

router = APIRouter(prefix="/api/auth", tags=["auth"])


class UserEnvelope(BaseModel):
    """Contract (docs/API.md): auth responses wrap the user as {"user": {...}}."""

    user: UserOut


@router.post("/login", response_model=UserEnvelope)
def login(payload: LoginRequest, request: Request, db: Session = Depends(get_db)) -> dict:
    user = get_user_by_email(db, payload.email)
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid credentials")
    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="このアカウントは凍結されています。管理者にお問い合わせください。",
        )
    request.session["user_id"] = user.id
    return {"user": user}


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(request: Request) -> Response:
    request.session.clear()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/me", response_model=UserEnvelope)
def me(user: User = Depends(current_user)) -> dict:
    return {"user": user}


@router.post("/change-password", status_code=status.HTTP_204_NO_CONTENT)
def change_password(
    payload: ChangePasswordRequest,
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
) -> Response:
    """自分のパスワードを変える。今のパスワードの確認が要る（他人が開きっぱなしの
    画面から勝手に変えられないように）。ログイン中の他の端末のセッションは
    cookie 方式なので、そのまま使える。"""
    if not verify_password(payload.current_password, user.password_hash):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="今のパスワードが違います")
    if len(payload.new_password) < MIN_PASSWORD_LEN:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"新しいパスワードは{MIN_PASSWORD_LEN}文字以上にしてください",
        )
    if payload.new_password == payload.current_password:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="今と同じパスワードです")
    user.password_hash = hash_password(payload.new_password)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
