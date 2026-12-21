# Deployer image for the HDI container content (REVIEW_AUDIT table).
# Built in-cluster by k8s/build/kaniko-db.yaml with --context-sub-path=db, so the
# build context root is this db/ folder. Run once as a Job (k8s/hdi-deploy-job.yaml):
# it connects to the bound HDI container and deploys/updates the table, then exits.
#
# node:20-slim (glibc) — @sap/hdi-deploy and its deps run cleanly here.
FROM node:20-slim
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# HDI content: src/ (.hdiconfig, .hdinamespace, *.hdbtable). Dotfiles included.
COPY . ./

# Deploy from the clean content root (src/ holds ONLY .hdiconfig/.hdinamespace/
# *.hdbtable), so the deployer never trips over package.json/Dockerfile. The
# hdi-deploy-job overrides this to first build VCAP_SERVICES from the binding.
CMD ["sh", "-c", "cd /app/src && exec node /app/node_modules/@sap/hdi-deploy/deploy.js"]
