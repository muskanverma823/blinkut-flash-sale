# Publish as a public GitHub repository

1. On GitHub, create a **new public repository** named `blinkut-flash-sale`. Do not initialize it with a README, license, or `.gitignore` because this project already contains those files.
2. Extract the project ZIP and open a terminal in the extracted `blinkut-flash-sale` folder.
3. Run:

```bash
git init
git add .
git commit -m "Build Blinkut flash sale backend"
git branch -M main
git remote add origin https://github.com/YOUR_GITHUB_USERNAME/blinkut-flash-sale.git
git push -u origin main
```

4. Confirm repository visibility is **Public**.
5. Do not commit `.env`, credentials, access tokens, or production secrets. `.gitignore` excludes `.env`.
