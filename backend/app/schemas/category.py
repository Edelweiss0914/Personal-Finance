from pydantic import BaseModel


class CategoryCreate(BaseModel):
    name: str
    kind: str  # income / expense / transfer


class CategoryRead(BaseModel):
    id: int
    name: str
    kind: str
    active: bool

    model_config = {"from_attributes": True}


class CategoryUpdate(BaseModel):
    name: str | None = None
    active: bool | None = None
