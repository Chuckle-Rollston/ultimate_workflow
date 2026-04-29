import uvicorn
import asyncio
from app.database import init_db

async def startup():
    await init_db()

if __name__ == "__main__":
    asyncio.run(startup())
    uvicorn.run("app.main:app", host="127.0.0.1", port=8000, reload=True)
