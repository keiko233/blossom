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

COPY requirements.txt requirements.yml ./
RUN pip install --no-cache-dir -r requirements.txt && \
    ansible-galaxy collection install -r requirements.yml -p /usr/share/ansible/collections

COPY playbooks/ ./playbooks/
COPY worker.py ./

RUN chown -R blossom:blossom /app

USER blossom

CMD ["python", "/app/worker.py"]
