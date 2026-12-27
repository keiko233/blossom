FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ANSIBLE_HOST_KEY_CHECKING=True \
    ANSIBLE_PIPELINING=True \
    ANSIBLE_STDOUT_CALLBACK=default \
    RUNNER_TMP_ROOT=/tmp/blossom-runner

RUN apt-get update && \
    apt-get install -y --no-install-recommends openssh-client ca-certificates && \
    rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /usr/sbin/nologin --uid 10001 blossom

WORKDIR /app

COPY requirements.txt ./
RUN --mount=type=cache,id=pip-cache,target=/root/.cache/pip \
    pip install -r requirements.txt

COPY requirements.yml ./
RUN ansible-galaxy collection install -r requirements.yml -p /usr/share/ansible/collections

COPY --chown=blossom:blossom playbooks/ ./playbooks/
COPY --chown=blossom:blossom worker.py ./

USER blossom

CMD ["python", "/app/worker.py"]
