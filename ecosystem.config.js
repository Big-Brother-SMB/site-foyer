module.exports = {
    apps : [{
        name: 'foyer-v2',
        script: 'main.js',
        watch: false,
        env: {
            NODE_ENV: 'production',
            PORT: 3001
        }
    }],
    deploy : {
        production : {
            user : 'root',
            host : '151.80.78.83',
            ref  : 'origin/main',
            ssh_options: "StrictHostKeyChecking=no",
            repo : 'git@github.com:Big-Brother-SMB/site-foyer.git',
            path : '/home/site-foyer',
            'pre-deploy-local': '',
            'post-deploy' : 'npm install && pm2 reload ecosystem.config.js --env production',
            'pre-setup': ''
        }
    }
};