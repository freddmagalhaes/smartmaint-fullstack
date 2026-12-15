terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
  # Bucket e chave vêm de backend.hcl (terraform init -backend-config=backend.hcl)
  backend "s3" {}
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "smartmaint", Environment = "production", ManagedBy = "terraform" }
  }
}

module "smartmaint" {
  source = "../../modules/smartmaint"

  environment              = "production"
  region                   = var.region
  domain_name              = var.domain_name
  route53_zone_id          = var.route53_zone_id
  email_domain             = var.email_domain
  email_from               = var.email_from
  alert_emails             = var.alert_emails
  github_oidc_provider_arn = var.github_oidc_provider_arn
  github_repository        = var.github_repository
  github_environment       = "production"
  monthly_budget_usd       = var.monthly_budget_usd
  app_environment          = var.app_environment

  # Piloto assistido (opção B, mínimo): 1 NAT, 1 container pequeno e banco
  # micro single-AZ, mantendo backup de 14 dias e proteção contra exclusão.
  # Para crescer (B+/completo), basta virar estas variáveis: db_multi_az,
  # nat_gateway_per_az, desired_count/max_count, task_cpu/task_memory e
  # db_instance_class. Ver descrição do PR que introduziu estes valores.
  vpc_cidr                 = "10.20.0.0/16"
  nat_gateway_per_az       = false
  desired_count            = 1
  max_count                = 2
  task_cpu                 = 256
  task_memory              = 512
  db_instance_class        = "db.t4g.micro"
  db_multi_az              = false
  db_backup_retention_days = 14
  db_deletion_protection   = true
}
